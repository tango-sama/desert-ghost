"use client";

import { useEffect, useState } from "react";
import { priceFmt, productImages } from "@/lib/firebase";
import {
  callFn,
  updateDocIn,
  deleteDocIn,
  orderStamp,
  type Order,
  type TrackingStatus,
  type TrackEvent,
  type CarrierKey,
} from "@/lib/admin";
import { useAdminStore } from "@/stores/admin-store";
import { cn } from "@/lib/utils";
import {
  inp,
  btn,
  rowActions,
  orderCardCls,
  orderItemsCls,
  tagOk,
  tagInfo,
  EmptyState,
  fmtDate,
  waIntl,
  TrackLabel,
  TrackReason,
} from "@/components/admin/ui";
import {
  CANCEL_FN,
  CO,
  CREATE_FN,
  isDelivered,
  isPastCancelWindow,
  orderCarrier,
  orderDate,
} from "@/components/admin/carriers";
import { nowMs } from "@/lib/time";
import { useDeliveryData } from "@/hooks/use-delivery-data";
import { NewOrderModal } from "@/components/admin/views/new-order-modal";
import { ClosetOverlay } from "@/components/admin/views/closet-overlay";
import { LinkOrderModal } from "@/components/admin/views/link-order-modal";
import { EditItemsModal } from "@/components/admin/views/edit-items-modal";
import {
  centersForCarrier,
  communeForCarrier,
  communeForCenter,
  communesForCarrier,
  feeForCarrier,
  isValidPhone,
  wilayasFor,
  type Carrier,
  type CarrierCache,
  type CarrierCenter,
  type DeliveryType,
} from "@/lib/delivery";

const TRACK_ICONS = ["📥", "📦", "🏭", "🚚", "✅"];
// ⚠️ marker sits on the line between "خرج للتوصيل" and the final step
const WARN_IDX = 3;

// Out-for-delivery state names across all three carriers' raw status text
// (ZR snake_case French "sortie_en_livraison"/"en_livraison", Noest
// "En livraison"/"Enlevé par le livreur", Yalidine "Out for delivery").
// Used to count delivery runs and detect redelivery.
const OUT_FOR_DELIVERY_RE =
  /out[_\s-]*for[_\s-]*delivery|en[_\s-]*(cours[_\s-]*de[_\s-]*)?livraison|sorti[ée]?[_\s-]*en?[_\s-]*livraison|sorti[ée]?|dispatch|chez[_\s-]*(le[_\s-]*)?livreur|enl[ée]v[ée]|remis[ée]?[_\s-]*au[_\s-]*livreur/i;
// Signals that an out-for-delivery is a REPEAT: ZR reports the situation name
// "مجددا" (again); other carriers use "again"/"redelivery"/"deuxième tentative".
const REDELIVERY_RE = /مجددا|again|redeliver|nouvelle tentative|deuxi[èe]me|2[eè]\b/i;

// How many times a parcel has gone out for delivery. ZR logs one event per
// attempt (`sortie_en_livraison` / `en_livraison`); an explicit «مجددا»/again
// situation name (or another carrier's repeat wording) is treated as at least
// a 2nd run even when the event log is thin. 0 = never out for delivery.
function deliveryRuns(ts: TrackingStatus | null | undefined): number {
  const evs = (ts?.events ?? []).filter((e) => e && e.date);
  const out = evs.filter((e) =>
    OUT_FOR_DELIVERY_RE.test(String(e.label ?? ""))
  ).length;
  const again = evs.some((e) =>
    REDELIVERY_RE.test(`${e.label ?? ""} ${e.content ?? ""}`)
  );
  return Math.max(out, again ? 2 : 0);
}

// ZR Express "Swap" — these 11 wilayas only allow a same-wilaya swap, never
// cross-wilaya (mirrored from the trinkl functions' own copy, which is the
// enforcement of record; this client-side copy only drives the warning in
// the swap modal below). Keep both lists in sync if ZR's rule ever changes.
const ZR_SWAP_SAME_WILAYA_ONLY_IDS = new Set([1, 8, 11, 30, 32, 45, 49, 52, 53, 54, 58]);
const ZR_MAX_SWAPS = 2;

// Batch label printing: the callable each carrier's labels come from, the
// payload key it takes, and the color of its floating print button.
type LabelCarrier = "noest" | "yalidine" | "zr";
const LABEL_FNS: Record<LabelCarrier, { name: string; arg: string; color: string }> = {
  noest: { name: "getNoestLabels", arg: "trackings", color: "#1E73E8" },
  yalidine: { name: "getYalidineLabels", arg: "orderIds", color: "#E3262D" },
  zr: { name: "getZrLabels", arg: "trackings", color: "#E8A413" },
};

function patchOrder(id: string, patch: Partial<Order>) {
  useAdminStore.setState((s) => ({
    orders: s.orders.map((o) =>
      String(o.id) === String(id) ? { ...o, ...patch } : o
    ),
  }));
}

// Merge a fresh getParcelStatus result into the order (the function also
// persists it server-side; this keeps the open panel in sync instantly).
function applyTrackingResult(o: Order, status: TrackingStatus): Partial<Order> {
  const patch: Partial<Order> = { trackingStatus: status };
  if (status?.carrier === "noest" && status.noestValidated && o.noest)
    patch.noest = { ...o.noest, validated: true };
  // ZR can heal a not-yet-resolved tracking number on refresh
  if (status?.carrier === "zr" && status.tracking && o.zr)
    patch.zr = { ...o.zr, tracking: status.tracking };
  return patch;
}

// `badge-class` from the carrier API is only a colour hint (green=success,
// red=problem, blue=in-progress) — never shown as raw text.
function badgeCls(b: unknown): "ok" | "bad" | "warn" | "info" | "" {
  const s = String(b ?? "").toLowerCase();
  if (/success/.test(s)) return "ok";
  if (/danger|error/.test(s)) return "bad";
  if (/warn/.test(s)) return "warn";
  if (/primary|info/.test(s)) return "info";
  return "";
}

const CLR_INK: Record<string, string> = {
  ok: "text-[var(--ok-ink)]",
  bad: "text-[var(--alert-ink)]",
  warn: "text-[var(--warn-ink)]",
  info: "text-[var(--info-ink)]",
};

// A carrier's own badge only classifies the STATE ("out for delivery",
// "delivered"...) — the free-text reason attached to it isn't reliably
// classified the same way (e.g. Noest hands back "Client ne répond pas"
// with no special badge at all, since the state itself is still just
// "delivery attempt"). Catch the reason text directly so a real delivery
// problem is never left in the same plain color as a routine update, no
// matter what the surrounding event's badge says.
const URGENT_REASON =
  /ne r[ée]pond pas|injoignable|absent|refus[ée]?|annul[ée]?|report[ée]|adresse (erron[ée]e|incorrecte|introuvable)|num[ée]ro (erron[ée]|incorrect)|hors zone|endommag[ée]|colis perdu/i;

// A "client not answering" state (ZR's "No Answer 1"/"No Answer 2", Noest's
// "Client ne répond pas"... ) — the parcel is still out for delivery but the
// delivery is failing, so the admin must call the client to settle it. The
// server flags these as a delivery-problem alert when it knows the state;
// this fallback catches the carrier's raw status text when it doesn't yet.
const NO_ANSWER_RE = /no answer|sans r[ée]ponse|ne r[ée]pond pas|injoignable|absent/i;

// Stage-badge / redelivery color: green normally, amber/orange for a 1st
// out-for-delivery run, red for a 2nd run or more. Applies to the stage badge
// and to the redelivery event titles in the activity log.
const AGAIN_TONE_CLS: Record<"ok" | "orange" | "red", string> = {
  ok: "bg-[var(--ok-bg)] text-[var(--ok-ink)]",
  orange: "bg-[var(--warn-bg)] text-[var(--warn-ink)]",
  red: "bg-[var(--alert-bg)] text-[var(--alert-ink)]",
};
// Text-only variant for the event titles — the badge classes above add a
// background, which a plain text run must not get.
const AGAIN_TONE_INK: Record<"ok" | "orange" | "red", string> = {
  ok: "text-[var(--ok-ink)]",
  orange: "text-[var(--warn-ink)]",
  red: "text-[var(--alert-ink)]",
};

// Active delivery-problem alert for an order's parcel, surfaced at the CARD
// level (red border + banner) — not just inside the tracker — because it needs
// the admin to act on it by calling the client. Null when the parcel is
// delivered, healthy, or the stored tracking status is stale for the order's
// current carrier/tracking.
function cardAlert(o: Order): string | null {
  const ts = o.trackingStatus;
  if (!ts) return null;
  const carrier = orderCarrier(o);
  if (!carrier || ts.carrier !== carrier || ts.tracking !== o[carrier]?.tracking)
    return null;
  if (isDelivered(o)) return null;
  if (ts.alert) return ts.alert;
  // ZR's "customer not answering" is a parcel situation, not a state — the
  // server surfaces it as zrSituationName once it surfaces the alert; this
  // fallback catches it on cached rows written before that server change.
  if (ts.zrSituationName && NO_ANSWER_RE.test(ts.zrSituationName))
    return "الزبون لا يرد — اتصل به لتسوية التوصيل";
  if (ts.lastLabel && NO_ANSWER_RE.test(ts.lastLabel))
    return "الزبون لا يرد — اتصل به لتسوية التوصيل";
  return null;
}

/* ── Delivery traffic light ──
   A mini traffic light on each order card's upper-left corner. All off by
   default; green once the delivery attempt has begun (out for delivery for
   home, arrived at the pickup desk for Stop Desk), orange after 24h without
   delivery, red after 48h — the carrier has had ~3 days to reach the client.
   The light disappears entirely once the parcel is delivered or returned.
   The clock anchors to the carrier's own EVENT timestamps, so it stays
   correct no matter when the admin last hit 🔄 تتبع. */
const DAY_MS = 24 * 60 * 60 * 1000;

// Explicit carrier events that prove a Stop Desk parcel reached the pickup
// desk. ZR reports `confirme_au_bureau` at EVERY hub (origin and destination),
// so these events must ALSO pass isDestinationEvent to disambiguate — only the
// destination one lights green. Kept intentionally conservative: if a
// carrier's wording never matches, its office parcels simply stay all-off
// until resolved rather than light green at the wrong moment.
const AT_DESK_RE =
  /stop[_\s-]?desk|point de retrait|pr[êe]t pour retrait|disponible|pickup|confirme_au_bureau|arriv[ée] au|d[ée]p[ôo]s[ée] au|au bureau/i;

// Best-effort "is this event in the destination wilaya?" check for desk
// arrivals. When either side carries no place name, accept the keyword match
// rather than silently never lighting up; when both exist, they must agree.
function isDestinationEvent(o: Order, e: TrackEvent): boolean {
  const place = `${e.location ?? ""} ${e.center ?? ""}`.trim();
  if (!place) return true;
  const norm = (s: string) =>
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  const p = norm(place);
  const fr = norm(String(o.wilayaFr ?? "")).trim();
  const ar = norm(String(o.wilaya ?? "")).trim();
  if (!fr && !ar) return true;
  if (fr && p.includes(fr)) return true;
  if (ar && p.includes(ar)) return true;
  return false;
}

// When the delivery "clock" starts for an order: the timestamp of the earliest
// event proving the parcel reached the delivery-attempt stage — out for
// delivery (home) or arrived at the pickup desk (Stop Desk). Null = not yet
// started → the light stays all-off.
function deliveryAttemptStart(o: Order, ts: TrackingStatus): number | null {
  const isOffice = o.deliveryType === "office";
  const evs = (ts.events ?? [])
    .filter((e) => e && e.date)
    .sort((a, b) => new Date(a.date!).getTime() - new Date(b.date!).getTime());
  for (const e of evs) {
    const t = new Date(e.date!).getTime();
    if (isNaN(t)) continue;
    const text = `${e.label ?? ""} ${e.content ?? ""}`;
    if (isOffice) {
      if (AT_DESK_RE.test(text) && isDestinationEvent(o, e)) return t;
    } else if (OUT_FOR_DELIVERY_RE.test(String(e.label ?? ""))) {
      return t;
    }
  }
  // Home fallback: stage 3 IS "out for delivery" by definition — a parcel
  // whose event wording slipped past the regex still has the stage to prove it.
  if (!isOffice && ts.stage != null && ts.stage >= WARN_IDX) {
    const t = ts.lastDate != null ? new Date(ts.lastDate).getTime() : NaN;
    if (isNaN(t) && ts.updatedAt) return ts.updatedAt;
    return isNaN(t) ? null : t;
  }
  return null;
}

type LightState = "hidden" | "off" | "green" | "orange" | "red";

function trafficLightState(o: Order): LightState {
  const carrier = orderCarrier(o);
  const ts = o.trackingStatus;
  if (!carrier || !ts || ts.carrier !== carrier || ts.tracking !== o[carrier]?.tracking)
    return "off";
  if (isDelivered(o)) return "hidden";
  // Return / cancel — no forward progress, delivery attempt over: no light.
  if (ts.stage == null) return "hidden";
  const start = deliveryAttemptStart(o, ts);
  if (start == null) return "off";
  const elapsed = nowMs() - start;
  if (elapsed < DAY_MS) return "green";
  if (elapsed < 2 * DAY_MS) return "orange";
  return "red";
}

function TrafficLight({ state }: { state: LightState }) {
  if (state === "hidden") return null;
  const tips: Record<LightState, string> = {
    hidden: "",
    off: "لم تصل الشحنة إلى مرحلة التوصيل بعد",
    green: "جاري التوصيل — أقل من 24 ساعة",
    orange: "أكثر من 24 ساعة بدون تسليم",
    red: "أكثر من 48 ساعة بدون تسليم",
  };
  const dots: { key: "green" | "orange" | "red"; cls: string; glow: string }[] = [
    { key: "green", cls: "bg-[var(--green)]", glow: "shadow-[0_0_6px_rgba(34,197,94,.95)]" },
    { key: "orange", cls: "bg-[#E8A413]", glow: "shadow-[0_0_6px_rgba(232,164,19,.95)]" },
    { key: "red", cls: "bg-[#E5484D]", glow: "shadow-[0_0_6px_rgba(229,72,77,.95)]" },
  ];
  return (
    <div
      title={tips[state]}
      aria-label={tips[state]}
      className="flex flex-col items-center gap-[3px] rounded-full border border-border bg-[var(--card-2)] p-[4px]"
    >
      {dots.map((d) => (
        <span
          key={d.key}
          className={cn(
            "block h-[7px] w-[7px] rounded-full transition-all",
            state === d.key ? cn(d.cls, d.glow) : "bg-[var(--border)]"
          )}
        />
      ))}
    </div>
  );
}

// Horizontally centre a stepper on its current/last-reached step by
// adjusting only the stepper's own scroll — never the page (delta-based,
// works in RTL too).
function centerStepper(pstep: Element) {
  let target: Element | null = pstep.querySelector(".pstep-node.cur");
  if (!target) {
    const done = pstep.querySelectorAll(".pstep-node.done");
    target = done[done.length - 1] ?? null;
  }
  if (!target) return;
  const pr = pstep.getBoundingClientRect();
  const tr = target.getBoundingClientRect();
  (pstep as HTMLElement).scrollLeft += tr.left + tr.width / 2 - (pr.left + pr.width / 2);
}

// After a refresh re-renders, bring this order's tracker into view and
// scroll its stepper to the current/last-reached step.
function scrollTrackerToCurrent(orderId: string) {
  requestAnimationFrame(() => {
    const ptrack = document.querySelector(`[data-ptrack="${orderId}"]`);
    if (!ptrack) return;
    const pstep = ptrack.querySelector(".pstep");
    let target: Element | null = null;
    if (pstep) {
      target = pstep.querySelector(".pstep-node.cur");
      if (!target) {
        const done = pstep.querySelectorAll(".pstep-node.done");
        target = done[done.length - 1] ?? null;
      }
    }
    if (target)
      target.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    else ptrack.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
}

// After refresh-all, snap every visible stepper to its own current step
// without ever scrolling the page (folded cards render no stepper).
function scrollAllSteppersToCurrent() {
  requestAnimationFrame(() => {
    document.querySelectorAll(".pstep").forEach(centerStepper);
  });
}

function TrackStepper({
  o,
  busy,
  onRefresh,
  onSwap,
}: {
  o: Order;
  busy: boolean;
  onRefresh: () => void;
  onSwap?: () => void;
}) {
  const carrier = orderCarrier(o);
  if (!carrier) return null;
  const color = CO[carrier].color;
  const ts = o.trackingStatus;

  const refreshBtn = (
    <button
      type="button"
      disabled={busy}
      onClick={onRefresh}
      className={cn(btn("blue", true), "mr-auto")}
      style={{ background: color }}
    >
      {busy ? "⏳ جاري التحقق..." : "🔄 تتبع"}
    </button>
  );

  if (!ts || ts.carrier !== carrier || ts.tracking !== o[carrier]?.tracking) {
    return (
      <div
        data-ptrack={o.id}
        className="mt-2.5 rounded-[11px] bg-[var(--card-2)] px-4 py-3.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 text-[.82rem] text-[var(--ink-3)]">
          لم يتم التحقق من حالة الطرد بعد.
          {refreshBtn}
        </div>
      </div>
    );
  }

  // Swap only ever appears once a manual 🔄 refresh has confirmed the
  // parcel's CURRENT situation is eligible — zrSwapEligible is only ever
  // set inside this fresh-`ts` branch, never as a default, so there is no
  // separate polling mechanism driving this button.
  const swapCount = Number((o.zr?.swapCount as number | undefined) || 0);
  const showSwap =
    carrier === "zr" &&
    !!ts.zrSwapEligible &&
    swapCount < ZR_MAX_SWAPS &&
    !!onSwap;
  const swapBtn = showSwap && (
    <button
      type="button"
      onClick={onSwap}
      className={cn(btn("blue", true))}
      style={{ background: CO.zr.color }}
    >
      🔄↔️ تبديل ({swapCount}/{ZR_MAX_SWAPS})
    </button>
  );

  const labels = ts.stageLabels ?? [];
  const hasAlert = !!ts.alert;
  const isReturn = ts.stage == null; // return / cancel — no forward progress
  let effStage = isReturn ? -1 : (ts.stage as number);
  // A delivery-problem ⚠️ means the parcel is NOT delivered — never let the
  // final step turn green while the triangle shows.
  if (hasAlert && !isReturn) effStage = Math.min(effStage, labels.length - 2);

  const lastDate = ts.lastDate ? fmtDate(ts.lastDate) : null;
  const updated = ts.updatedAt ? fmtDate(ts.updatedAt) : null;
  const carrierName = CO[carrier]?.name ?? carrier;
  // Show all three layers: our Arabic stage badge, the carrier's state
  // translated to Arabic, and — via TrackLabel — the carrier's exact original
  // string beside it. So it stays clear what step we display, what the carrier
  // called it, AND exactly what the delivery API literally reported.
  const evs = (ts.events ?? []).filter((e) => e && e.date);
  // How many times the parcel has gone out for delivery (same count the order
  // card's glow uses). A 1st run is amber/orange; a 2nd run or more is red and
  // carries the «مجددا» (again) suffix — «مجددا مجددا» from the 3rd run on.
  // The colour only shows while the parcel is CURRENTLY out for delivery.
  const runs = deliveryRuns(ts);
  const redelivery = runs >= 2;
  const againSuffix = runs >= 3 ? " مجددا مجددا" : redelivery ? " مجددا" : "";
  const outNow = !isReturn && !hasAlert && ts.stage === WARN_IDX;
  const againTone: "ok" | "orange" | "red" =
    outNow ? (redelivery ? "red" : "orange") : "ok";
  const isAgainEvent = (e: TrackEvent) =>
    runs >= 1 && OUT_FOR_DELIVERY_RE.test(String(e.label ?? ""));
  const stageAr =
    !isReturn && ts.stage != null
      ? redelivery && ts.stage === WARN_IDX
        ? `${labels[ts.stage]}${againSuffix}`
        : labels[ts.stage]
      : null;
  // The «مجددا»/«مجددا مجددا» suffix for an out-for-delivery event that's part
  // of a redelivery — empty unless it is one, or when the carrier already
  // carried the situation name in the label. Both guards deliberately test the
  // RAW label; TrackLabel then appends this to the ARABIC head only, so the
  // raw echo it prints stays a faithful quote of the carrier payload.
  const againSuffixFor = (e: TrackEvent) =>
    redelivery &&
    OUT_FOR_DELIVERY_RE.test(String(e.label ?? "")) &&
    !/مجددا|again/i.test(String(e.label ?? ""))
      ? againSuffix
      : "";
  // The single most recent activity event — the parcel's current "situation".
  // Picked by max date so it stays correct even if events ever arrive
  // unsorted, not by array position.
  const latest = evs.reduce<TrackEvent | null>(
    (best, e) =>
      !best || new Date(e.date!).getTime() > new Date(best.date!).getTime() ? e : best,
    null
  );

  return (
    <div
      data-ptrack={o.id}
      className="mt-2.5 rounded-[11px] bg-[var(--card-2)] px-4 py-3.5"
    >
      {/* The stepper is ALWAYS shown — an alert/return only adds a ⚠️
          marker and a badge, never a banner replacing the tracker. */}
      <div className="pstep flex items-start overflow-x-auto pb-0.5">
        {labels.map((lab, i) => {
          const reached = i <= effStage;
          const isCur = i === effStage && !hasAlert;
          const warnHere = hasAlert && i === WARN_IDX;
          return (
            <div key={i} className="contents">
              <div
                className={cn(
                  "pstep-node flex w-[74px] flex-shrink-0 flex-col items-center",
                  reached && "done",
                  isCur && "cur"
                )}
              >
                <div
                  className={cn(
                    "flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full border-2 text-[.9rem]",
                    reached
                      ? "border-[var(--green)] bg-[var(--green)] text-white"
                      : "border-border bg-card text-[var(--ink-3)]",
                    isCur && "shadow-[0_0_0_4px_rgba(34,197,94,.25)]"
                  )}
                >
                  {reached ? "✓" : TRACK_ICONS[i] || "•"}
                </div>
                <div
                  className={cn(
                    "mt-1.5 text-center text-[.66rem] font-bold leading-[1.4]",
                    isCur
                      ? "text-[var(--green)]"
                      : reached
                        ? "text-[var(--ink-2)]"
                        : "text-[var(--ink-3)]"
                  )}
                >
                  {lab}
                </div>
              </div>
              {i < labels.length - 1 && (
                <div
                  className={cn(
                    "relative mx-0.5 mt-[15px] h-0.5 min-w-4 flex-1",
                    i < effStage
                      ? "bg-[var(--green)]"
                      : warnHere
                        ? "bg-destructive"
                        : "bg-border"
                  )}
                >
                  {warnHere && (
                    <span
                      title={ts.alert}
                      className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-[60%] text-base leading-none drop-shadow-[0_1px_2px_rgba(0,0,0,.4)]"
                    >
                      🔺
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3 flex flex-col gap-1.5 text-[.72rem] text-[var(--ink-3)]">
        <div className="flex flex-wrap items-center gap-2">
          {isReturn ? (
            <span className="max-w-full rounded-xl bg-[rgba(229,72,77,.2)] px-2.5 py-1 text-[.75rem] font-extrabold break-words text-[var(--alert-ink)]">
              ⚠️ {ts.alert || "—"}
            </span>
          ) : hasAlert ? (
            <span className="max-w-full rounded-xl bg-[var(--alert-bg)] px-2.5 py-1 text-[.75rem] font-extrabold break-words text-[var(--alert-ink)]">
              🔺 {ts.alert}
            </span>
          ) : stageAr ? (
            <span
              className={cn(
                "rounded-full px-2.5 py-1 text-[.75rem] font-extrabold",
                AGAIN_TONE_CLS[againTone],
                againTone === "ok" && "whitespace-nowrap"
              )}
            >
              {stageAr}
            </span>
          ) : null}
          {ts.lastLabel && (
            <span className="text-[.74rem] text-[var(--ink-2)]">
              حالة {carrierName}:{" "}
              <TrackLabel raw={ts.lastLabel} className="font-extrabold text-foreground" />
            </span>
          )}
        </div>
        {/* The livreur carrying the parcel (Noest reports driver_name/phone) —
            the single most useful piece of info while out for delivery. */}
        {!isReturn && ts.livreur?.name && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--teal-bg)] px-2.5 py-1.5">
            <span className="font-extrabold text-[var(--teal-ink)]">🚚 مع المندوب:</span>
            <b className="font-extrabold text-foreground">{ts.livreur.name}</b>
            {ts.livreur.phone && (
              <a
                href={`tel:${ts.livreur.phone}`}
                className="rounded-md bg-card px-2 py-0.5 font-bold text-[var(--teal-ink)] no-underline hover:underline"
              >
                📞 {ts.livreur.phone}
              </a>
            )}
          </div>
        )}
        <div className="text-[.7rem] text-[var(--ink-3)]">
          {lastDate ? `🕒 آخر حدث: ${lastDate}` : ""}
          {ts.lastLocation ? `${lastDate ? " · " : ""}📍 ${ts.lastLocation}` : ""}
          {updated
            ? `${lastDate || ts.lastLocation ? " · " : ""}🔄 تحديث: ${updated}`
            : ""}
        </div>
      </div>

      <div className={`${rowActions} mt-3`}>
        {refreshBtn}
        {swapBtn}
      </div>

      {/* Activity details from the carrier API — agent, hub, causer and the
          reason — folded by default; click "تفاصيل الشحنة" to expand. */}
      {evs.length > 0 && (
        <details className="group mt-3 border-t border-border pt-2.5">
          <summary className="cursor-pointer select-none list-none text-[.74rem] font-extrabold text-[var(--ink-2)] [&::-webkit-details-marker]:hidden">
            <span className="text-[var(--ink-3)] group-open:hidden">▸ </span>
            <span className="hidden text-[var(--ink-3)] group-open:inline">▾ </span>
            📋 تفاصيل الشحنة ({evs.length})
          </summary>
          <div className="mt-2">
            {/* Current status + latest situation, above the full activity log. */}
            <div className="mb-2.5 rounded-[11px] bg-[var(--card-2)] px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[.72rem]">
                <span className="font-extrabold text-[var(--ink-3)]">حالة الشحنة:</span>
                {isReturn ? (
                  <span className="max-w-full rounded-xl bg-[rgba(229,72,77,.2)] px-2.5 py-1 font-extrabold break-words text-[var(--alert-ink)]">
                    ⚠️ {ts.alert || "—"}
                  </span>
                ) : hasAlert ? (
                  <span className="max-w-full rounded-xl bg-[var(--alert-bg)] px-2.5 py-1 font-extrabold break-words text-[var(--alert-ink)]">
                    🔺 {ts.alert}
                  </span>
                ) : stageAr ? (
                  <span
                    className={cn(
                      "rounded-full px-2.5 py-1 font-extrabold",
                      AGAIN_TONE_CLS[againTone],
                      againTone === "ok" && "whitespace-nowrap"
                    )}
                  >
                    {stageAr}
                  </span>
                ) : null}
                {ts.lastLabel && (
                  <span className="text-[var(--ink-2)]">
                    حالة {carrierName}:{" "}
                    <TrackLabel raw={ts.lastLabel} className="font-extrabold text-foreground" />
                  </span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[.7rem] text-[var(--ink-3)]">
                <span className="font-extrabold text-[var(--ink-2)]">وضعية الشحنة:</span>
                {latest ? (
                  <>
                    <TrackLabel
                      raw={latest.label}
                      suffix={againSuffixFor(latest)}
                      className={cn(
                        "font-extrabold",
                        isAgainEvent(latest)
                          ? AGAIN_TONE_INK[againTone]
                          : "text-foreground"
                      )}
                    />
                    {latest.driver && <span>🚚 المندوب: {latest.driver}</span>}
                    {latest.by && (
                      <span>
                        {latest.driver ? `🏢 ${latest.by}` : `🚚 ${latest.by}`}
                      </span>
                    )}
                    {latest.center && <span>🏢 {latest.center}</span>}
                    {latest.location && (
                      <span className="text-[var(--teal-ink)]">📍 {latest.location}</span>
                    )}
                    {latest.content && (
                      <span>
                        📝 <TrackReason raw={latest.content} />
                      </span>
                    )}
                    {latest.date && <span>🕒 {fmtDate(latest.date)}</span>}
                  </>
                ) : (
                  <span>لا توجد تفاصيل نشاط بعد</span>
                )}
              </div>
            </div>
            {evs
              .slice()
              .reverse()
              .map((e, i) => {
                const cls = badgeCls(e.badge);
                const d = e.date ? fmtDate(e.date) : "";
                const bits: React.ReactNode[] = [];
                if (e.driver) bits.push(`🚚 المندوب: ${e.driver}`);
                if (e.by) bits.push(e.driver ? `🏢 ${e.by}` : `🚚 ${e.by}`);
                if (e.center) bits.push(`🏢 ${e.center}`);
                if (e.location)
                  bits.push(
                    <span key="loc" className="text-[var(--teal-ink)]">
                      📍 {e.location}
                    </span>
                  );
                if (e.causer) bits.push(`المصدر: ${e.causer}`);
                if (e.content)
                  bits.push(
                    <span key="c">
                      📝 السبب:{" "}
                      {/* URGENT_REASON still reads the RAW reason — the colour
                          decision must not depend on whether we translated it. */}
                      <TrackReason
                        raw={e.content}
                        className={cn(
                          "font-bold",
                          URGENT_REASON.test(e.content) ? CLR_INK.bad : CLR_INK[cls]
                        )}
                      />
                    </span>
                  );
                if (d) bits.push(`🕒 ${d}`);
                return (
                  <div
                    key={i}
                    className="mb-1.5 rounded-lg border-r-2 border-border bg-card px-2.5 py-1.5"
                  >
                    <div className="text-[.76rem]">
                      <TrackLabel
                        raw={e.label}
                        suffix={againSuffixFor(e)}
                        className={cn(
                          "font-extrabold",
                          isAgainEvent(e)
                            ? AGAIN_TONE_INK[againTone]
                            : cn("text-foreground", CLR_INK[cls])
                        )}
                      />
                    </div>
                    {bits.length > 0 && (
                      <div className="mt-0.5 flex flex-wrap gap-0.5 text-[.68rem] text-[var(--ink-3)]">
                        {bits.map((b, j) => (
                          <span key={j}>
                            {j > 0 && " · "}
                            {b}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>
        </details>
      )}
    </div>
  );
}

// One lowercase haystack per order for the topbar search box: number,
// customer, phone, location, address and item titles.
function orderHaystack(o: Order): string {
  return [
    o.num,
    o.id,
    o.customer,
    o.phone,
    o.wilaya,
    o.baladiya,
    o.address,
    ...(o.items ?? []).map((it) => it.title),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

// The order's wilaya id is normally saved directly at order time
// (selectedWilaya.id) — older orders that predate that field are resolved
// by matching the saved wilaya name against the target carrier's own list;
// Algeria's 58 wilaya codes are the same official numbering every carrier
// uses, so this is only ever a name lookup, never a cross-carrier translation.
function resolveOrderWilayaId(
  o: Order,
  co: Carrier,
  cache: CarrierCache
): string | number | null {
  const raw = o.wilayaId;
  if (typeof raw === "string" || typeof raw === "number") return raw;
  const match = wilayasFor(co, cache).find(
    (w) => w.ar === o.wilaya || w.fr === o.wilayaFr
  );
  return match ? match.id : null;
}

// The stop desk currently saved on the order — by its own id when one was
// recorded against THIS carrier, otherwise by name (`o.baladiya`) — matched
// against the desks this carrier runs in the order's wilaya. Every carrier
// keeps its
// own agency network, so a desk name that is valid for one company is
// meaningless — and rejected at parcel creation ("مكتب الطرد غير مطابق") —
// for another. Names carry irregular whitespace and slight wording
// differences between carriers' own feeds (e.g. ZR hub names like
// "Hub Menea 58  مكتب المنيعة"), so names are compared as collapsed lowercase
// text — the same normalisation «ربط طلب» uses when it matches a parcel's desk.
// `loose` also accepts a desk whose name merely contains (or is contained in)
// the saved one — good enough to PRESELECT a likely desk for the admin to
// confirm, never good enough to skip asking: the carrier matches the name it
// is sent, so a near-miss is still a rejected parcel.
function matchOrderDesk(
  o: Order,
  co: Carrier,
  cache: CarrierCache,
  loose = false
): CarrierCenter | null {
  const wid = resolveOrderWilayaId(o, co, cache);
  if (wid == null) return null;
  const desks = centersForCarrier(co, wid, cache);
  // An id recorded against THIS carrier is the desk itself — no name matching
  // needed, and it still identifies the desk when `baladiya` was never set.
  // An id from another carrier's list means nothing here and is ignored.
  if (o.deskCarrier === co && o.deskId != null) {
    const byId = desks.find((d) => String(d.id) === String(o.deskId));
    if (byId) return byId;
  }
  const saved = String(o.baladiya ?? "").trim();
  if (!saved) return null;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const want = norm(saved);
  const exact = desks.find((d) => norm(String(d.name)) === want);
  if (exact || !loose) return exact ?? null;
  return (
    desks.find((d) => {
      const a = norm(String(d.name));
      return a.includes(want) || want.includes(a);
    }) ?? null
  );
}

// Whether the desk saved on a Stop Desk order can be used as-is for THIS
// carrier. Unknown (no synced desk list for that wilaya) is deliberately NOT
// treated as a mismatch: with no list to check against there is nothing to
// pick from either, so blocking would dead-end the admin on a parcel that may
// well create fine — see requestCreateParcel.
function orderDeskUsableFor(o: Order, co: Carrier, cache: CarrierCache): boolean {
  const wid = resolveOrderWilayaId(o, co, cache);
  if (wid == null) return true;
  if (centersForCarrier(co, wid, cache).length === 0) return true;
  return matchOrderDesk(o, co, cache) != null;
}

function isStopDesk(o: Order): boolean {
  return o.deliveryType === "office" || o.deliveryType === "desk";
}

// The commune THIS carrier would address the parcel to, if the order already
// carries one it recognises — the single thing every createXParcel function
// needs (Yalidine `to_commune_name`, Noest `commune`, ZR's district
// territory), and the thing it rejects the parcel over when it's wrong.
// `communeFr` is the field they read; `baladiya` is only a fallback, and only
// meaningful for Home orders, where it IS the commune — on a Stop Desk order
// it holds the desk's own name, which no carrier accepts as a commune.
// Null = this order has nothing this carrier can deliver to yet, so the admin
// must be asked before the parcel is created.
function orderCommuneForCarrier(
  o: Order,
  co: Carrier,
  cache: CarrierCache
): string | null {
  const wid = resolveOrderWilayaId(o, co, cache);
  if (wid == null) return null;
  const saved = String(o.communeFr ?? "").trim();
  if (saved) {
    const known = communeForCarrier(co, wid, saved, cache);
    if (known) return known;
  }
  if (isStopDesk(o)) return null;
  const b = String(o.baladiya ?? "").trim();
  return b ? communeForCarrier(co, wid, b, cache) : null;
}

export function OrdersView() {
  const orders = useAdminStore((s) => s.orders);
  const products = useAdminStore((s) => s.products);
  const toast = useAdminStore((s) => s.toast);
  const ordersSearch = useAdminStore((s) => s.ordersSearch);

  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [refreshAllLabel, setRefreshAllLabel] = useState<string | null>(null);
  // Label-print selection, keyed `${carrier}:${id}` — the id is the tracking
  // for Noest/ZR and the order id for Yalidine (its label URL lives on the
  // order doc).
  const [labelSel, setLabelSel] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<
    Record<string, { note?: string; price?: string }>
  >({});
  // user fold/unfold overrides; without one, a card starts folded when the
  // order is old news (placed over 7 days ago or already delivered)
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  const [newOrderOpen, setNewOrderOpen] = useState(false);
  const [linkOrderOpen, setLinkOrderOpen] = useState(false);
  const [closetOpen, setClosetOpen] = useState(false);
  const [editItemsOrderId, setEditItemsOrderId] = useState<string | null>(null);

  // The traffic light's 24h/48h escalation is computed from wall-clock time —
  // tick once a minute so an open tab flips green→orange→red live without a
  // manual refresh or a Firestore change.
  const [, setClock] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setClock((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  const cache = useDeliveryData();
  // Asks where, in THIS carrier's own lists, the parcel is going — before it
  // is created, instead of letting the carrier reject it. Carries the desk
  // (Stop Desk orders only) and the commune the parcel will be addressed by;
  // see requestCreateParcel for when it opens.
  const [deskPrompt, setDeskPrompt] = useState<{
    orderId: string;
    co: CarrierKey;
    deskId: string;
    commune: string;
  } | null>(null);
  const [deskSaving, setDeskSaving] = useState(false);

  // ZR Express "Swap" prompt — opened from the Swap button in TrackStepper
  // (only rendered once a refresh confirms eligibility). All four fields
  // are independently optional, matching ZR's own dashboard Swap menu.
  const [swapPrompt, setSwapPrompt] = useState<{
    orderId: string;
    amount: string;
    phone1: string;
    phone2: string;
    wilayaId: string;
    communeName: string;
  } | null>(null);
  const [swapSaving, setSwapSaving] = useState(false);

  // Orders are listed by date placed, newest first; the sticky topbar
  // search narrows the list (and what refresh-all touches) live.
  const q = ordersSearch.trim().toLowerCase();
  const list = orders
    .slice()
    .sort((a, b) => orderStamp(b) - orderStamp(a))
    .filter((o) => !q || orderHaystack(o).includes(q));
  // Every card starts folded: the summary line (name, wilaya, phone, price)
  // is what the admin scans down the list, and the details are opened one
  // order at a time. `folds` only ever holds cards the admin opened or
  // closed by hand, so clearing an entry returns that card to folded.
  const cardOpen = (o: Order) => folds[String(o.id)] ?? false;
  const anyTracked = list.some((o) => !!orderCarrier(o));
  const openTracked = list.filter((o) => orderCarrier(o) && cardOpen(o));
  const selectedLabels = (co: LabelCarrier) =>
    Object.keys(labelSel)
      .filter((k) => labelSel[k] && k.startsWith(co + ":"))
      .map((k) => k.slice(co.length + 1));
  const labelBars = (["noest", "yalidine", "zr"] as const)
    .map((co) => ({ co, ids: selectedLabels(co) }))
    .filter((b) => b.ids.length > 0);
  const selectedIds = Object.keys(selected).filter((k) => selected[k]);
  const allSelected = list.length > 0 && list.every((o) => selected[String(o.id)]);

  function toggleSelectAll() {
    setSelected((s) => {
      const n = { ...s };
      if (list.every((o) => n[String(o.id)])) {
        for (const o of list) delete n[String(o.id)];
      } else {
        for (const o of list) n[String(o.id)] = true;
      }
      return n;
    });
  }

  function setBusyKey(key: string, on: boolean) {
    setBusy((b) => ({ ...b, [key]: on }));
  }

  // After a bulk refresh, drop the order's fold override so the card returns
  // to folded — the batch leaves the list decluttered once it is done.
  function clearFold(oid: string) {
    setFolds((f) => {
      if (!(oid in f)) return f;
      const n = { ...f };
      delete n[oid];
      return n;
    });
  }

  // A single-order refresh is always triggered from inside that order's own
  // (already open) card — force it to stay open even if the result is
  // "delivered", so the admin actually sees the stepper land on the final
  // step instead of the card folding out from under them. Written as a whole
  // new map so it upholds the accordion rule (one open card) on its own.
  function forceOpen(oid: string) {
    setFolds({ [oid]: true });
  }

  async function refreshTracking(orderId: string) {
    const key = `track:${orderId}`;
    setBusyKey(key, true);
    try {
      const status = await callFn<TrackingStatus>("getParcelStatus", { orderId });
      const o = useAdminStore.getState().orders.find(
        (x) => String(x.id) === String(orderId)
      );
      if (o) patchOrder(orderId, applyTrackingResult(o, status));
      forceOpen(orderId);
      scrollTrackerToCurrent(orderId);
    } catch (err) {
      console.error("getParcelStatus", err);
      toast(
        "تعذّر جلب حالة الطرد: " + ((err as Error | null)?.message ?? "خطأ")
      );
    } finally {
      setBusyKey(key, false);
    }
  }

  function requestSwap(o: Order) {
    setSwapPrompt({
      orderId: String(o.id),
      amount: "",
      phone1: "",
      phone2: "",
      wilayaId: "",
      communeName: "",
    });
  }

  async function submitSwap() {
    if (!swapPrompt) return;
    const o = orders.find((x) => String(x.id) === swapPrompt.orderId);
    if (!o) return;

    const amountRaw = swapPrompt.amount.trim();
    const phone1 = swapPrompt.phone1.trim();
    const phone2 = swapPrompt.phone2.trim();
    const wilayaId = swapPrompt.wilayaId.trim();
    const communeName = swapPrompt.communeName.trim();

    if (!amountRaw && !phone1 && !phone2 && !wilayaId) {
      toast("اختاري تغييراً واحداً على الأقل: سعر، هاتف، أو ولاية جديدة");
      return;
    }
    let amount: number | null = null;
    if (amountRaw) {
      amount = Number(amountRaw);
      if (isNaN(amount) || amount < 0 || amount > 150000) {
        toast("سعر غير صالح");
        return;
      }
    }
    if (phone1 && !isValidPhone(phone1)) {
      toast("رقم الهاتف الجديد غير صالح");
      return;
    }
    if (phone2 && !isValidPhone(phone2)) {
      toast("رقم الهاتف الاحتياطي غير صالح");
      return;
    }
    if (wilayaId && !communeName) {
      toast("اختاري البلدية الجديدة");
      return;
    }

    const oldWid = Number(o.wilayaId);
    const newWid = wilayaId ? Number(wilayaId) : null;
    const crossWilaya = newWid != null && (!oldWid || newWid !== oldWid);
    if (crossWilaya && ZR_SWAP_SAME_WILAYA_ONLY_IDS.has(oldWid)) {
      toast("هذه الولاية لا تسمح إلا بالتبديل داخل نفس الولاية");
      return;
    }

    const parts: string[] = [];
    if (amount != null) parts.push(`السعر الجديد: ${amount} د.ج`);
    if (phone1) parts.push(`هاتف جديد: ${phone1}`);
    if (phone2) parts.push(`هاتف احتياطي: ${phone2}`);
    if (newWid != null) {
      const w = wilayasFor("zr", cache).find((w) => Number(w.id) === newWid);
      parts.push(`ولاية جديدة: ${w?.ar ?? newWid} - ${communeName}`);
      parts.push(
        crossWilaya
          ? "رسوم التبديل: 100 د.ج (ولاية مختلفة)"
          : "رسوم التبديل: 50 د.ج (نفس الولاية)"
      );
    }
    if (!confirm(`تبديل طرد ZR Express (Swap)؟\n${parts.join("\n")}`)) return;

    setSwapSaving(true);
    try {
      const res = await callFn<{ ok: true; requestId: string; swapCount: number }>(
        "swapZrParcel",
        {
          orderId: o.id,
          amount: amount ?? undefined,
          phone1: phone1 || undefined,
          phone2: phone2 || undefined,
          wilayaId: newWid ?? undefined,
          communeName: communeName || undefined,
        }
      );
      patchOrder(o.id, {
        zr: { ...o.zr, swapCount: res.swapCount },
        ...(phone1 ? { phone: phone1 } : {}),
      });
      setSwapPrompt(null);
      toast(`تم إرسال طلب التبديل ✓ (${res.swapCount}/${ZR_MAX_SWAPS})`);
      await refreshTracking(String(o.id));
    } catch (err) {
      console.error("swapZrParcel", err);
      alert(
        "تعذّر إرسال طلب التبديل:\n" +
          ((err as Error | null)?.message ?? "خطأ غير معروف")
      );
    } finally {
      setSwapSaving(false);
    }
  }

  // Refreshes parcels one at a time (not in parallel) so we don't burst
  // past carrier rate limits. Only orders whose card is expanded are
  // refreshed — folded ones (old or already delivered) are skipped.
  async function refreshAllTracking() {
    const targets = openTracked;
    if (!targets.length) {
      toast("لا توجد طلبات مفتوحة بها طرود لتحديثها");
      return;
    }
    let ok = 0;
    let fail = 0;
    for (let i = 0; i < targets.length; i++) {
      const o = targets[i];
      setRefreshAllLabel(`⏳ جاري التحديث... (${i + 1}/${targets.length})`);
      try {
        const status = await callFn<TrackingStatus>("getParcelStatus", {
          orderId: o.id,
        });
        patchOrder(String(o.id), applyTrackingResult(o, status));
        clearFold(String(o.id));
        ok++;
      } catch (err) {
        console.error("getParcelStatus", o.id, err);
        fail++;
      }
      await new Promise((r) => setTimeout(r, 350));
    }
    setRefreshAllLabel(null);
    scrollAllSteppersToCurrent();
    toast(`تم تحديث ${ok} طرد` + (fail ? ` — تعذّر تحديث ${fail}` : ""));
  }

  // Label PDFs are fetched by a callable per carrier (Noest needs the API
  // token, ZR returns a file URL from an authenticated call, Yalidine labels
  // are merged server-side), so several labels arrive as ONE PDF. A callable
  // may instead return `urls` (a label that isn't a PDF) — those are opened
  // as-is.
  async function openLabels(co: LabelCarrier, ids: string[], busyKey?: string) {
    if (!ids.length) return;
    if (busyKey) setBusyKey(busyKey, true);
    const w = window.open("about:blank", "_blank");
    try {
      const fn = LABEL_FNS[co];
      const res = await callFn<{ pdf?: string; urls?: string[]; failed?: string[] }>(
        fn.name,
        { [fn.arg]: ids }
      );
      if (res?.pdf) {
        const bin = atob(res.pdf);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([arr], { type: "application/pdf" }));
        if (w) w.location = url;
        else window.open(url, "_blank");
      } else if (res?.urls?.length) {
        const [first, ...rest] = res.urls;
        if (w) w.location = first;
        else window.open(first, "_blank");
        for (const u of rest) window.open(u, "_blank");
        if (rest.length)
          toast(`تم فتح ${res.urls.length} وصل — اسمحي بالنوافذ المنبثقة إن لم تظهر كلها`);
      } else {
        throw new Error("لم يتم إرجاع أي وصل");
      }
      if (res?.failed?.length) alert("تعذّر تجهيز وصول:\n" + res.failed.join("\n"));
    } catch (err) {
      console.error(LABEL_FNS[co].name, err);
      try {
        w?.close();
      } catch {}
      alert("تعذّر جلب الوصل:\n" + ((err as Error | null)?.message ?? "خطأ"));
    } finally {
      if (busyKey) setBusyKey(busyKey, false);
    }
  }

  const toggleLabel = (key: string, on: boolean) =>
    setLabelSel((s) => ({ ...s, [key]: on }));

  async function createParcel(co: CarrierKey, orderId: string) {
    const o = useAdminStore.getState().orders.find(
      (x) => String(x.id) === String(orderId)
    );
    if (!o) return;
    const draft = drafts[orderId] ?? {};
    const note = (draft.note ?? o.deliveryLabel ?? "").trim();
    if (!note) {
      toast("أدخلي اسم المنتج الذي سيظهر على وصل التوصيل أولاً");
      return;
    }
    const praw = (draft.price ?? "").trim();
    let parcelPrice: number | null = null;
    if (praw !== "") {
      const pn = Number(praw);
      if (isNaN(pn) || pn < 0) {
        toast("سعر الطرد غير صالح");
        return;
      }
      parcelPrice = pn;
    } else if (o.parcelPrice != null) {
      parcelPrice = o.parcelPrice;
    }
    const label = CO[co].name;
    const origTotal = o.total != null ? o.total : o.subtotal;
    if (
      !confirm(
        `إنشاء طرد ${label} لـ ${o.customer || o.num}؟\nاسم المنتج على الوصل: «${note}»\nسعر الطرد: ` +
          (parcelPrice != null
            ? `${parcelPrice} د.ج (بدلاً من ${origTotal})`
            : `${origTotal} د.ج (بدون تغيير)`)
      )
    )
      return;
    const key = `parcel:${co}:${orderId}`;
    setBusyKey(key, true);
    try {
      await updateDocIn("orders", orderId, { deliveryLabel: note, parcelPrice });
      patchOrder(orderId, { deliveryLabel: note, parcelPrice });
      const d = await callFn<{
        tracking?: string;
        label?: string;
        validated?: boolean;
        alreadyCreated?: boolean;
      }>(CREATE_FN[co], { orderId });
      patchOrder(orderId, {
        [co]: {
          tracking: d.tracking,
          label: d.label ?? null,
          validated: d.validated,
          createdAt: nowMs(),
        },
        fulfilled: true,
      });
      toast(
        d.alreadyCreated
          ? "الطرد موجود مسبقاً ✓"
          : `تم إنشاء طرد ${label} ✓ ${d.tracking ?? ""}`
      );
    } catch (err) {
      console.error(CREATE_FN[co], err);
      alert(
        `تعذّر إنشاء طرد ${label}:\n` +
          ((err as Error | null)?.message ?? "خطأ غير معروف")
      );
    } finally {
      setBusyKey(key, false);
    }
  }

  // A carrier button was clicked to create a parcel. Every createXParcel
  // Cloud Function addresses the parcel by COMMUNE NAME — Yalidine's
  // `to_commune_name`, Noest's `commune`, ZR's district territory — read from
  // the order's `communeFr`, and each carrier only accepts a commune from its
  // OWN list. A Stop Desk order additionally has to name a desk that carrier
  // actually runs. Send either one wrong and the carrier refuses the parcel
  // outright ("فشل إنشاء طلب Noest…", "رفضت Yalidine الطرد…") — which is what
  // an order carrying another company's commune spelling, or a `baladiya`
  // holding a desk name rather than a commune, does every single time.
  //
  // So: create immediately only when this order already names a destination
  // THIS carrier recognises. Otherwise ask — the popup is the only thing
  // standing between a mismatched order and a rejected parcel:
  //   • the admin picked a different company than the one on the order (its
  //     commune spelling and its desk both belong to the other carrier, and
  //     the Stop Desk fee changes with the company too);
  //   • the order carries no commune this carrier serves — including every
  //     Stop Desk order saved before `communeFr` was written, whose only
  //     location is a desk name; and
  //   • a Stop Desk order whose desk isn't one this carrier runs.
  function requestCreateParcel(co: CarrierKey, o: Order) {
    const wid = resolveOrderWilayaId(o, co, cache);
    const office = isStopDesk(o);
    const switchingCompany = !!o.deliveryCompany && o.deliveryCompany !== co;
    // With no resolvable wilaya there is no list to check against and none to
    // offer either, so asking would only dead-end the admin: fall back to the
    // company-switch check alone, exactly as before.
    if (wid == null) {
      if (office && switchingCompany) {
        setDeskPrompt({ orderId: String(o.id), co, deskId: "", commune: "" });
        return;
      }
      createParcel(co, String(o.id));
      return;
    }

    const commune = orderCommuneForCarrier(o, co, cache);
    const deskOk = !office || orderDeskUsableFor(o, co, cache);
    if (!switchingCompany && commune && deskOk) {
      createParcel(co, String(o.id));
      return;
    }

    // Preselect whatever this carrier does recognise, so the common case is
    // one click to confirm: the equivalent desk when it runs one under the
    // saved name, and that desk's own commune (or the order's, for Home).
    const desk = office ? matchOrderDesk(o, co, cache, true) : null;
    setDeskPrompt({
      orderId: String(o.id),
      co,
      deskId: desk ? String(desk.id) : "",
      commune:
        (desk ? communeForCenter(co, wid, desk, cache) : commune) ??
        commune ??
        "",
    });
  }

  async function confirmDeskAndCreateParcel(
    o: Order,
    co: CarrierKey,
    desk: { id: number | string; name: string } | null,
    commune: string,
    newFee: number | null
  ) {
    setDeskSaving(true);
    try {
      // Different carriers charge different Stop Desk fees for the same
      // wilaya, so switching carrier can change the price the customer
      // owes — recompute deliveryFee/total for the NEW carrier instead of
      // silently keeping the old carrier's fee.
      const baseSubtotal =
        o.subtotal != null
          ? o.subtotal
          : o.total != null && o.deliveryFee != null
            ? o.total - o.deliveryFee
            : (o.total ?? 0);
      const patch: Partial<Order> = {
        // `baladiya` is what the panel and the receipt show: the desk's own
        // name for Stop Desk, the commune itself for Home. `communeFr` is
        // what the carrier is actually given, and `deskId`/`deskCarrier` name
        // the exact desk in THIS carrier's list — a desk id from the company
        // that was switched away from would address the wrong office, so it
        // is replaced, not left behind.
        baladiya: desk ? desk.name : commune,
        communeFr: commune,
        ...(desk
          ? { deskId: desk.id, deskCarrier: co }
          : { deskId: null, deskCarrier: null }),
        deliveryCompany: co,
        ...(newFee != null ? { deliveryFee: newFee, total: baseSubtotal + newFee } : {}),
      };
      await updateDocIn("orders", o.id, patch);
      patchOrder(o.id, patch);
      setDeskPrompt(null);
      createParcel(co, String(o.id));
    } catch (err) {
      console.error(err);
      toast("تعذّر حفظ الوجهة المختارة");
    } finally {
      setDeskSaving(false);
    }
  }

  async function toggleFulfilled(o: Order) {
    if (o.fulfilled) {
      // "تعليم كجديد": always clear the delivery label / parcel price / any
      // created carrier tracking, so the order goes back to its starting
      // state — regardless of whether a parcel was actually created. The
      // label can be typed into the note field (saved on blur) before a
      // parcel ever exists, so it must be cleared even when there's no
      // carrier tracking to clear alongside it.
      const carrier = orderCarrier(o);
      const hasDeliveryData = !!(o.deliveryLabel || o.parcelPrice != null || carrier);
      if (
        hasDeliveryData &&
        !confirm(
          carrier
            ? `سيتم محاولة إلغاء طرد ${CO[carrier].name} لدى شركة التوصيل عبر الـ API، ثم حذف بيانات الوصل من هذا الطلب حتى تتمكني من إنشاء وصل جديد بأي شركة توصيل. إذا تعذّر الإلغاء (مثلاً لأن الطرد بدأ الشحن بالفعل) فلن يُحذف شيء. متابعة؟`
            : "سيتم حذف اسم المنتج على الوصل لهذا الطلب حتى تتمكني من إدخاله من جديد. متابعة؟"
        )
      )
        return;

      const key = `reset:${o.id}`;
      setBusyKey(key, true);
      // Cancel with the carrier FIRST — only clear our own record of the
      // parcel once it's confirmed gone on their side. If cancellation
      // fails (e.g. it already shipped), abort entirely and leave the
      // order untouched, so we never lose track of a parcel that's still
      // live with the carrier.
      if (carrier) {
        try {
          await callFn(CANCEL_FN[carrier], { orderId: o.id });
        } catch (err) {
          console.error(CANCEL_FN[carrier], err);
          setBusyKey(key, false);
          alert(
            `تعذّر إلغاء طرد ${CO[carrier].name} لدى شركة التوصيل:\n` +
              ((err as Error | null)?.message ?? "خطأ غير معروف") +
              `\n\nلم يتم حذف أي شيء — يمكنك إلغاء الطرد يدوياً من لوحة ${CO[carrier].name} ثم إعادة المحاولة.`
          );
          return;
        }
      }

      const patch: Partial<Order> = {
        fulfilled: false,
        status: "New",
        deliveryLabel: null,
        parcelPrice: null,
        yalidine: null,
        noest: null,
        zr: null,
        trackingStatus: null,
      };
      try {
        await updateDocIn("orders", o.id, patch);
        patchOrder(o.id, patch);
      } catch (e) {
        console.error(e);
        toast("فشل");
      } finally {
        setBusyKey(key, false);
      }
      return;
    }
    const v = !o.fulfilled;
    try {
      await updateDocIn("orders", o.id, { fulfilled: v, status: v ? "Done" : "New" });
      patchOrder(o.id, { fulfilled: v, status: v ? "Done" : "New" });
    } catch (e) {
      console.error(e);
      toast("فشل");
    }
  }

  async function delOrder(id: string) {
    if (!confirm("حذف هذا الطلب؟")) return;
    try {
      await deleteDocIn("orders", id);
      useAdminStore.setState((s) => ({
        orders: s.orders.filter((x) => String(x.id) !== String(id)),
      }));
      toast("تم الحذف");
    } catch (e) {
      console.error(e);
      toast("فشل الحذف");
    }
  }

  async function deleteSelected() {
    const ids = selectedIds;
    if (!ids.length) return;
    if (!confirm(`حذف ${ids.length} طلب${ids.length > 1 ? "ات" : ""}؟`)) return;
    setBusyKey("bulk-delete", true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => deleteDocIn("orders", id))
      );
      const deleted = ids.filter((_, i) => results[i].status === "fulfilled");
      const failed = ids.length - deleted.length;
      useAdminStore.setState((s) => ({
        orders: s.orders.filter((x) => !deleted.includes(String(x.id))),
      }));
      setSelected((s) => {
        const n = { ...s };
        for (const id of deleted) delete n[id];
        return n;
      });
      toast(
        `تم حذف ${deleted.length} طلب` + (failed ? ` — تعذّر حذف ${failed}` : "")
      );
    } finally {
      setBusyKey("bulk-delete", false);
    }
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button type="button" className={btn("rose", true)} onClick={() => setNewOrderOpen(true)}>
          ➕ إضافة طلب
        </button>
        <button type="button" className={btn("blue", true)} onClick={() => setLinkOrderOpen(true)}>
          🔗 ربط طلب
        </button>
        <button type="button" className={btn("green", true)} onClick={() => setClosetOpen(true)}>
          🗄️ خزانة
        </button>
        {anyTracked && (
          <button
            type="button"
            className={btn("blue", true)}
            disabled={refreshAllLabel != null}
            onClick={refreshAllTracking}
          >
            {refreshAllLabel ??
              `🔄 تحديث حالة الطرود المفتوحة (${openTracked.length})`}
          </button>
        )}
        {list.length > 0 && (
          <button type="button" className={btn("gray", true)} onClick={toggleSelectAll}>
            {allSelected ? "✕ إلغاء تحديد الكل" : `☑️ تحديد الكل (${list.length})`}
          </button>
        )}
      </div>

      {!list.length && (
        q ? (
          <EmptyState icon="🔍" text="لا توجد طلبات مطابقة للبحث" />
        ) : (
          <EmptyState icon="📦" text="لا توجد طلبات بعد" />
        )
      )}

      {selectedIds.length > 0 && (
        <div className="fixed bottom-5 right-5 z-[300] rounded-full bg-destructive px-2 py-1.5 shadow-[0_10px_30px_rgba(0,0,0,.35)]">
          <button
            type="button"
            disabled={!!busy["bulk-delete"]}
            onClick={deleteSelected}
            className="cursor-pointer bg-transparent px-3 py-1 text-[.78rem] font-extrabold text-white"
          >
            {busy["bulk-delete"]
              ? "⏳ جاري الحذف..."
              : `🗑️ حذف المحدد (${selectedIds.length})`}
          </button>
        </div>
      )}

      {labelBars.length > 0 && (
        <div className="fixed bottom-5 left-1/2 z-[300] flex -translate-x-1/2 flex-wrap justify-center gap-2">
          {labelBars.map(({ co, ids }) => (
            <div
              key={co}
              className="rounded-full px-2 py-1.5 shadow-[0_10px_30px_rgba(0,0,0,.35)]"
              style={{ background: LABEL_FNS[co].color }}
            >
              <button
                type="button"
                disabled={!!busy[`${co}-print`]}
                onClick={() => openLabels(co, ids, `${co}-print`)}
                className="cursor-pointer bg-transparent px-3 py-1 text-[.78rem] font-extrabold text-white"
              >
                {busy[`${co}-print`]
                  ? "⏳ جاري تجهيز الوصول..."
                  : `🖨️ طباعة وصول ${CO[co].name} (${ids.length})`}
              </button>
            </div>
          ))}
        </div>
      )}

      {deskPrompt &&
        (() => {
          const o = orders.find((x) => String(x.id) === deskPrompt.orderId);
          if (!o) return null;
          const co = deskPrompt.co;
          const wid = resolveOrderWilayaId(o, co, cache);
          const office = isStopDesk(o);
          const desks = wid != null && office ? centersForCarrier(co, wid, cache) : [];
          const communeList = wid != null ? communesForCarrier(co, wid, cache) : [];
          const desk = desks.find((d) => String(d.id) === deskPrompt.deskId) ?? null;
          const prevCoName = o.deliveryCompany
            ? (CO[o.deliveryCompany as CarrierKey]?.name ?? o.deliveryCompany)
            : "—";
          // Two ways into this popup (see requestCreateParcel): a real company
          // switch, or a destination this company doesn't recognise — they
          // need different wording, since the second one isn't the admin
          // changing anything.
          const switching = !!o.deliveryCompany && o.deliveryCompany !== co;
          // Each carrier prices Stop Desk delivery differently for the same
          // wilaya — switching carrier can change what the customer owes,
          // so recompute it here instead of silently keeping the old fee.
          const newFee =
            wid != null
              ? feeForCarrier(co, wid, (o.deliveryType as DeliveryType) || "office", cache)
              : null;
          // Only a real company switch re-prices the order: the Stop Desk rate
          // is per-carrier, so keeping the old company's fee would be wrong.
          // Correcting the destination for the SAME company must never move
          // the price the customer already agreed to, whatever the synced grid
          // says today.
          const feeChanged =
            switching && newFee != null && o.deliveryFee != null && newFee !== o.deliveryFee;
          // ...so the box shows what the order will actually be charged: the
          // new carrier's rate on a switch, the order's own untouched fee when
          // we're only correcting the destination.
          const shownFee = switching ? newFee : (o.deliveryFee ?? newFee);
          // A desk pick drives the commune: the parcel is addressed to the
          // commune that desk sits in, not to wherever the order was pointing
          // before. Only fall back to the admin's current pick when the desk's
          // own commune can't be read out of its name/address.
          const chooseDesk = (deskId: string) =>
            setDeskPrompt((d) => {
              if (!d) return d;
              const picked = desks.find((x) => String(x.id) === deskId) ?? null;
              const derived =
                picked && wid != null ? communeForCenter(co, wid, picked, cache) : null;
              return { ...d, deskId, commune: derived ?? d.commune };
            });
          const ready = (!office || !!desk) && !!deskPrompt.commune;
          return (
            <div
              className="fixed inset-0 z-[500] flex items-center justify-center bg-black/60 p-6"
              onClick={(e) => e.target === e.currentTarget && setDeskPrompt(null)}
            >
              <div className="w-full max-w-[440px] rounded-2xl border border-border bg-card p-6 shadow-[var(--shadow-lg)]">
                <h3 className="mb-2 text-[1.05rem] font-extrabold">
                  {switching
                    ? `🚚 تغيير شركة التوصيل إلى ${CO[co].name}`
                    : `📍 تحديد وجهة الطرد لدى ${CO[co].name}`}
                </h3>
                <p className="mb-4 text-[.82rem] leading-relaxed text-[var(--ink-3)]">
                  {switching ? (
                    <>
                      اخترتِ {CO[co].name} بدلاً من {prevCoName}. لكل شركة
                      قائمة بلدياتها {office ? "ومكاتبها " : ""}الخاصة، وإن
                      أرسلنا لها وجهة شركة أخرى سترفض الطرد — أكّدي الوجهة لدى{" "}
                      {CO[co].name} في ولاية {o.wilaya || "—"}:
                    </>
                  ) : (
                    <>
                      الوجهة المسجَّلة على هذا الطلب
                      {o.baladiya ? ` «${o.baladiya}» ` : " "}غير موجودة في
                      قوائم {CO[co].name} في ولاية {o.wilaya || "—"}، ولو
                      أنشأنا الطرد بها سترفضه الشركة. اختاري الوجهة الصحيحة
                      لديها:
                    </>
                  )}
                </p>

                {office && (
                  <label className="mb-3 block">
                    <span className="mb-1 block text-[.78rem] font-bold text-[var(--ink-3)]">
                      🏢 المكتب (Stop Desk)
                    </span>
                    <select
                      className={cn(inp, "px-3.5 py-[.55rem] text-[.85rem]")}
                      value={deskPrompt.deskId}
                      onChange={(e) => chooseDesk(e.target.value)}
                    >
                      <option value="">
                        {desks.length
                          ? "اختاري المكتب"
                          : "لا توجد مكاتب متاحة لهذه الولاية لدى هذه الشركة"}
                      </option>
                      {desks.map((d) => (
                        <option key={d.id} value={String(d.id)}>
                          {d.address ? `${d.name} — ${d.address}` : d.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="block">
                  <span className="mb-1 block text-[.78rem] font-bold text-[var(--ink-3)]">
                    📍 البلدية التي يُرسَل إليها الطرد
                  </span>
                  <select
                    className={cn(inp, "px-3.5 py-[.55rem] text-[.85rem]")}
                    value={deskPrompt.commune}
                    onChange={(e) =>
                      setDeskPrompt((d) => (d ? { ...d, commune: e.target.value } : d))
                    }
                  >
                    <option value="">
                      {communeList.length
                        ? "اختاري البلدية"
                        : "لا توجد بلديات متاحة لهذه الولاية لدى هذه الشركة"}
                    </option>
                    {communeList.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                  {office && (
                    <span className="mt-1 block text-[.72rem] leading-relaxed text-[var(--ink-3)]">
                      هذه هي البلدية التي تُرسَل إليها الشركة الطرد (بلدية
                      المكتب) — تُملأ تلقائياً عند اختيار المكتب، وتُصحَّح
                      يدوياً إن لزم.
                    </span>
                  )}
                </label>

                <div className="mt-3 rounded-lg bg-[var(--card-2)] px-3 py-2 text-[.8rem]">
                  💰 رسم التوصيل لدى {CO[co].name}:{" "}
                  <b className="text-foreground">
                    {shownFee != null ? priceFmt(shownFee) : "—"}
                  </b>
                  {feeChanged && (
                    <span className="text-[var(--ink-3)]">
                      {" "}
                      (بدلاً من {priceFmt(o.deliveryFee!)} لدى {prevCoName})
                    </span>
                  )}
                </div>
                <div className={cn(rowActions, "mt-4 justify-end")}>
                  <button
                    type="button"
                    className={btn("gray", true)}
                    onClick={() => setDeskPrompt(null)}
                  >
                    إلغاء
                  </button>
                  <button
                    type="button"
                    disabled={!ready || deskSaving}
                    className={btn("blue", true)}
                    onClick={() =>
                      confirmDeskAndCreateParcel(
                        o,
                        co,
                        desk,
                        deskPrompt.commune,
                        switching ? newFee : null
                      )
                    }
                  >
                    {deskSaving ? "⏳ جاري الحفظ..." : "تأكيد وإنشاء الطرد"}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

      {swapPrompt &&
        (() => {
          const o = orders.find((x) => String(x.id) === swapPrompt.orderId);
          if (!o) return null;
          const wid = swapPrompt.wilayaId ? Number(swapPrompt.wilayaId) : null;
          const communes = wid != null ? communesForCarrier("zr", wid, cache) : [];
          const oldWid = Number(o.wilayaId);
          const crossWilaya = wid != null && (!oldWid || wid !== oldWid);
          const restricted = crossWilaya && ZR_SWAP_SAME_WILAYA_ONLY_IDS.has(oldWid);
          const swapCount = Number(o.zr?.swapCount || 0);
          return (
            <div
              className="fixed inset-0 z-[500] flex items-center justify-center bg-black/60 p-6"
              onClick={(e) => e.target === e.currentTarget && setSwapPrompt(null)}
            >
              <div className="w-full max-w-[440px] rounded-2xl border border-border bg-card p-6 shadow-[var(--shadow-lg)]">
                <h3 className="mb-2 text-[1.05rem] font-extrabold">
                  🔄↔️ تبديل طرد ZR Express (Swap)
                </h3>
                <p className="mb-4 text-[.82rem] leading-relaxed text-[var(--ink-3)]">
                  الاستخدام: {swapCount}/{ZR_MAX_SWAPS} — اختاري تغييراً واحداً أو أكثر:
                </p>

                <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                  سعر جديد (اختياري)
                </label>
                <input
                  className={cn(inp, "mb-3 px-3.5 py-[.55rem] text-[.85rem]")}
                  type="number"
                  min={0}
                  max={150000}
                  inputMode="numeric"
                  value={swapPrompt.amount}
                  onChange={(e) =>
                    setSwapPrompt((s) => (s ? { ...s, amount: e.target.value } : s))
                  }
                />

                <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                  هاتف رئيسي جديد (اختياري)
                </label>
                <input
                  className={cn(inp, "mb-3 px-3.5 py-[.55rem] text-[.85rem]")}
                  inputMode="tel"
                  value={swapPrompt.phone1}
                  onChange={(e) =>
                    setSwapPrompt((s) => (s ? { ...s, phone1: e.target.value } : s))
                  }
                />

                <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                  هاتف احتياطي (اختياري)
                </label>
                <input
                  className={cn(inp, "mb-3 px-3.5 py-[.55rem] text-[.85rem]")}
                  inputMode="tel"
                  value={swapPrompt.phone2}
                  onChange={(e) =>
                    setSwapPrompt((s) => (s ? { ...s, phone2: e.target.value } : s))
                  }
                />

                <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                  ولاية جديدة (اختياري)
                </label>
                <select
                  className={cn(inp, "mb-3 px-3.5 py-[.55rem] text-[.85rem]")}
                  value={swapPrompt.wilayaId}
                  onChange={(e) =>
                    setSwapPrompt((s) =>
                      s ? { ...s, wilayaId: e.target.value, communeName: "" } : s
                    )
                  }
                >
                  <option value="">بدون تغيير</option>
                  {wilayasFor("zr", cache).map((w) => (
                    <option key={w.id} value={String(w.id)}>
                      {w.ar}
                    </option>
                  ))}
                </select>

                {wid != null && (
                  <>
                    <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                      بلدية جديدة
                    </label>
                    <select
                      className={cn(inp, "mb-3 px-3.5 py-[.55rem] text-[.85rem]")}
                      value={swapPrompt.communeName}
                      onChange={(e) =>
                        setSwapPrompt((s) =>
                          s ? { ...s, communeName: e.target.value } : s
                        )
                      }
                    >
                      <option value="">اختاري البلدية</option>
                      {communes.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>

                    {restricted ? (
                      <div className="mb-3 rounded-lg bg-[var(--alert-bg)] px-3 py-2 text-[.8rem] font-bold text-[var(--alert-ink)]">
                        ⚠️ هذه الولاية لا تسمح إلا بالتبديل داخل نفس الولاية
                      </div>
                    ) : (
                      <div className="mb-3 rounded-lg bg-[var(--card-2)] px-3 py-2 text-[.8rem]">
                        💰 رسوم التبديل:{" "}
                        <b className="text-foreground">
                          {crossWilaya
                            ? "100 د.ج (ولاية مختلفة)"
                            : "50 د.ج (نفس الولاية)"}
                        </b>
                      </div>
                    )}
                  </>
                )}

                <div className={cn(rowActions, "mt-4 justify-end")}>
                  <button
                    type="button"
                    className={btn("gray", true)}
                    onClick={() => setSwapPrompt(null)}
                  >
                    إلغاء
                  </button>
                  <button
                    type="button"
                    disabled={swapSaving || restricted}
                    className={btn("blue", true)}
                    onClick={submitSwap}
                  >
                    {swapSaving ? "⏳ جاري الإرسال..." : "تأكيد وطلب التبديل"}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

      {list.map((o) => {
        const oid = String(o.id);
        const oco = CO[(o.deliveryCompany as CarrierKey) ?? "yalidine"] ?? CO.yalidine;
        const carrier = orderCarrier(o);
        const when = orderDate(o);
        const isOpen = cardOpen(o);
        const isStaffOrder =
          o.source === "admin_phone" || o.source === "seller_direct";
        const isSunguardOrder = o.source === "landing_sunguard";
        const picList = (o.items ?? [])
          .map((it) => {
            let img = it.image;
            if (!img) {
              const p = products.find((x) => String(x.id) === String(it.id));
              img = p ? productImages(p)[0] : undefined;
            }
            return img ? { img, qty: it.qty ?? it.quantity ?? 1 } : null;
          })
          .filter(Boolean) as { img: string; qty: number }[];
        const draft = drafts[oid] ?? {};
        const dimCls = o.fulfilled
          ? "opacity-55 grayscale-[.6] transition-all group-hover:opacity-85 group-hover:grayscale-[.25]"
          : "";
        // A delivery-problem alert makes the WHOLE card red — including its
        // source halo — because it overrides the customer/staff neon below:
        // the admin must notice it and call the client, not scroll past it.
        const cAlert = cardAlert(o);
        // A parcel CURRENTLY out for delivery also takes the halo over from
        // the customer/staff neon: amber/orange on the 1st run, red on a 2nd
        // run or more — so every parcel being delivered stands out and a
        // repeat delivery reads as urgent. Same `deliveryRuns` count the
        // tracker uses, so the card and its badge always agree.
        const tsO = o.trackingStatus;
        const runs = deliveryRuns(tsO);
        const outNow =
          tsO != null &&
          tsO.alert == null &&
          !isDelivered(o) &&
          tsO.stage === WARN_IDX;
        const odGlow = outNow ? (runs >= 2 ? "red" : "orange") : null;

        return (
          <div
            key={oid}
            className={cn(orderCardCls, "group", !isOpen && "opacity-[.82]")}
            style={
              cAlert
                ? {
                    borderColor: "var(--alert-ink)",
                    boxShadow:
                      "inset 4px 0 0 var(--alert-ink), 0 0 18px rgba(229,72,77,.5)",
                  }
                : odGlow === "red"
                  ? {
                      borderColor: "var(--alert-ink)",
                      boxShadow:
                        "inset 4px 0 0 var(--alert-ink), 0 0 18px rgba(229,72,77,.5)",
                    }
                  : odGlow === "orange"
                    ? {
                        borderColor: "#E8A413",
                        boxShadow:
                          "inset 4px 0 0 #E8A413, 0 0 18px rgba(232,164,19,.45)",
                      }
                    : // Neon halo marks orders placed by website customers themselves;
                      // staff-entered orders (admin phone / seller direct) stay plain.
                      // The sunguard landing page gets its own pink neon so it's
                      // visually distinct from other customer-placed orders (blue) —
                      // checkout, collagen, and glutathione orders all share that
                      // blue halo (#00D1FF), distinguished from each other only by
                      // their badge tag below.
                      isSunguardOrder
                      ? {
                          borderColor: "#FF2EC4",
                          boxShadow:
                            "inset 4px 0 0 #FF2EC4, 0 0 14px rgba(255,46,196,.35)",
                        }
                      : !isStaffOrder
                        ? {
                            borderColor: "#00D1FF",
                            boxShadow:
                              "inset 4px 0 0 #00D1FF, 0 0 14px rgba(0,209,255,.30)",
                          }
                        : undefined
            }
          >
            {/* Delivery-problem alert — always visible, even on a folded card,
                with a one-tap call so the admin can settle it with the client. */}
            {cAlert && (
              <div className="mb-3 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-[10px] bg-[var(--alert-bg)] px-3 py-2 ring-1 ring-[var(--alert-ink)]">
                <span className="text-[.8rem] font-extrabold text-[var(--alert-ink)]">
                  🔺 {cAlert}
                </span>
                {o.phone && (
                  <a
                    href={`tel:${o.phone}`}
                    className="rounded-md bg-card px-2.5 py-1 text-[.76rem] font-extrabold text-[var(--alert-ink)] no-underline hover:underline"
                  >
                    📞 اتصل بالزبون
                  </a>
                )}
                {o.phone && (
                  <a
                    href={`https://wa.me/${waIntl(o.phone)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-md bg-card px-2.5 py-1 text-[.76rem] font-extrabold text-[#25D366] no-underline hover:underline"
                  >
                    💬 واتساب
                  </a>
                )}
                {o.phone && (
                  <span className="num text-[.74rem] text-[var(--ink-3)]">
                    {o.phone}
                  </span>
                )}
              </div>
            )}
            {/* always-visible summary — click to fold/unfold */}
            <div
              className="cursor-pointer"
              onClick={() => {
                // A text selection (e.g. copying the customer's name or
                // phone number) wins over the fold/unfold toggle — otherwise
                // finishing a drag-select on this header would also
                // collapse/expand the card out from under the selection.
                if (window.getSelection()?.toString()) return;
                // Accordion: at most one card is ever open, so opening this
                // one collapses whatever else was expanded. Every card is
                // folded by default, which makes both branches a whole new
                // map rather than an edit of the old one — opening keeps
                // just this card, closing keeps nothing.
                setFolds(isOpen ? {} : { [oid]: true });
              }}
            >
              <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <span
                    onClick={(e) => e.stopPropagation()}
                    className="mr-1 inline-block align-middle"
                  >
                    <input
                      type="checkbox"
                      title="تحديد الطلب"
                      checked={!!selected[oid]}
                      onChange={(e) =>
                        setSelected((s) => ({ ...s, [oid]: e.target.checked }))
                      }
                      className="h-[17px] w-[17px] cursor-pointer accent-destructive"
                    />
                  </span>
                  <span className={o.fulfilled ? tagOk : tagInfo}>
                    {o.fulfilled ? "تم التنفيذ" : "جديد"}
                  </span>
                  {o.source === "admin_phone" && (
                    <span className="mr-1 inline-block rounded-full bg-[var(--purple-bg)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-[var(--purple-ink)]">
                      📞 أدخلتيه بنفسك
                    </span>
                  )}
                  {o.source === "admin_linked" && (
                    <span className="mr-1 inline-block rounded-full bg-[var(--pink-bg)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-[var(--pink-ink)]">
                      🔗 طرد مربوط
                    </span>
                  )}
                  {o.source === "seller_direct" && (
                    <span className="mr-1 inline-block rounded-full bg-[rgba(217,168,108,.18)] px-[9px] py-[2px] text-[.72rem] text-[var(--gold)]">
                      🧾 بائع مباشر
                    </span>
                  )}
                  {o.source === "landing_collagen" && (
                    <span className="mr-1 inline-block rounded-full bg-[var(--teal-bg)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-[var(--teal-ink)]">
                      🧴 صفحة الكولاجين
                    </span>
                  )}
                  {o.source === "landing_glutathione" && (
                    <span className="mr-1 inline-block rounded-full bg-[var(--cyan-bg)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-[var(--cyan-ink)]">
                      💊 صفحة الجلوتاثيون
                    </span>
                  )}
                  {isSunguardOrder && (
                    <span className="mr-1 inline-block rounded-full bg-[var(--pink-bg)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-[var(--pink-ink)]">
                      🍉 صفحة واقي الشمس
                    </span>
                  )}
                  {o.wilaya ? (
                    <span
                      className="mr-1 inline-block rounded-full px-[9px] py-[2px] text-[.72rem] font-extrabold"
                      style={{ background: oco.bg, color: oco.ink }}
                    >
                      {oco.icon} {oco.name} ·{" "}
                      {o.deliveryType === "office" ? "مكتب (Stop Desk)" : "منزل"}
                    </span>
                  ) : (
                    <span className="mr-1 inline-block rounded-full bg-[rgba(229,72,77,.16)] px-[9px] py-[2px] text-[.72rem] font-extrabold text-destructive">
                      📍 بانتظار تأكيد العنوان
                    </span>
                  )}
                  <b className="mr-1.5">{o.num ?? o.id}</b>
                  <div className="mt-1 text-[.78rem] text-[var(--ink-3)]">
                    {when ? fmtDate(when) : ""}
                  </div>
                </div>
                <div className="flex items-start gap-2">
                  <div className="text-left">
                    <div className="text-[1.1rem] font-black text-[var(--rose)]">
                      {priceFmt(o.total != null ? o.total : o.subtotal)}
                    </div>
                    {o.deliveryFee != null && (
                      <div className="mt-0.5 text-[.7rem] text-[var(--ink-3)]">
                        منتجات {priceFmt(o.subtotal)} + توصيل {priceFmt(o.deliveryFee)}
                      </div>
                    )}
                  </div>
                  <TrafficLight state={trafficLightState(o)} />
                </div>
              </div>

              {/* customer / location / phone stay visible when folded, in the
                  order the admin reads them when calling a client: name, then
                  wilaya, then the number to dial. */}
              <div className="flex flex-wrap gap-5 text-[.82rem] text-[var(--ink-2)]">
                <span>👤 {o.customer}</span>
                {o.wilaya && (
                  <span>
                    📍 {o.wilaya} - {o.baladiya}
                  </span>
                )}
                <span className="num">📱 {o.phone}</span>
                {o.wilaya && (
                  <>
                    {o.address && <span>🏠 {o.address}</span>}
                    <span>
                      🚚 {o.deliveryType === "office" ? "مكتب (Stop Desk)" : "منزل"}
                      {o.deliveryFee != null ? ` · ${priceFmt(o.deliveryFee)}` : ""}
                    </span>
                  </>
                )}
              </div>

              <div className="mt-2.5 text-[.72rem] font-extrabold text-[var(--ink-3)]">
                {isOpen ? "▾ إخفاء التفاصيل" : "▸ عرض التفاصيل"}
              </div>
            </div>

            {/* grid-rows 0fr→1fr is the CSS trick for animating to/from an
                intrinsic ("auto") height — a plain max-height transition
                would need a guessed cap and either clip tall carts or
                animate a lot of empty space. */}
            <div
              className={cn(
                "grid transition-[grid-template-rows] duration-300 ease-in-out",
                isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              )}
            >
              {/* inert while folded — the content is still in the DOM for
                  the height animation, but must stay untabbable and
                  invisible to screen readers, same as when it was unmounted. */}
              <div className="overflow-hidden" inert={!isOpen}>
                <div className={dimCls}>
                  {picList.length > 0 && (
                    <>
                      <div className="mt-2 flex gap-2.5 overflow-x-auto rounded-[11px] bg-[var(--card-2)] p-2.5">
                        {picList.map((pi, i) => (
                          <div key={i} className="relative flex-shrink-0">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={pi.img}
                              alt=""
                              loading="lazy"
                              onError={(e) => {
                                (e.currentTarget.parentElement as HTMLElement).style.display =
                                  "none";
                              }}
                              className="block h-24 w-24 rounded-[10px] border border-border bg-white object-cover"
                            />
                            {pi.qty > 1 && (
                              <b className="absolute -top-1.5 -right-1.5 flex h-[22px] min-w-[22px] items-center justify-center rounded-full border-2 border-card bg-[#22C55E] px-[5px] text-[.72rem] font-black text-white">
                                ×{pi.qty}
                              </b>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="my-2 flex justify-center gap-1.5">
                        {(o.items ?? []).map((_, i) => (
                          <i key={i} className="block h-2 w-2 rounded-full bg-[#22C55E]" />
                        ))}
                      </div>
                    </>
                  )}

                  <div className={orderItemsCls}>
                    {(o.items ?? []).length
                      ? (o.items ?? []).map((it, i) => (
                          <div key={i}>
                            • {it.title} ×{it.qty ?? it.quantity ?? 1}
                          </div>
                        ))
                      : "—"}
                  </div>

                  {o.yalidine?.tracking && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-[11px] bg-[var(--yal-bg)] px-4 py-3 text-[.84rem] text-[var(--yal-ink)]">
                      <input
                        type="checkbox"
                        title="تحديد للطباعة"
                        checked={!!labelSel[`yalidine:${oid}`]}
                        onChange={(e) => toggleLabel(`yalidine:${oid}`, e.target.checked)}
                        className="h-[17px] w-[17px] flex-shrink-0 cursor-pointer accent-[#E3262D]"
                      />
                      <span>📦 طرد Yalidine:</span>
                      <b className="num">{o.yalidine.tracking}</b>
                      <span>·</span>
                      <a
                        href="#"
                        title="فتح وصل التوصيل PDF"
                        onClick={(e) => {
                          e.preventDefault();
                          void openLabels("yalidine", [oid]);
                        }}
                        className="text-[var(--yal-link)] underline"
                      >
                        طباعة الوصل
                      </a>
                    </div>
                  )}
                  {o.noest?.tracking && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-[11px] bg-[rgba(91,141,239,.12)] px-4 py-3 text-[.84rem] text-[var(--info-ink)]">
                      <input
                        type="checkbox"
                        title="تحديد للطباعة"
                        checked={!!labelSel[`noest:${o.noest.tracking}`]}
                        onChange={(e) =>
                          toggleLabel(`noest:${o.noest!.tracking!}`, e.target.checked)
                        }
                        className="h-[17px] w-[17px] flex-shrink-0 cursor-pointer accent-[#1E73E8]"
                      />
                      <span>🔵 طرد Noest:</span>
                      <a
                        href="#"
                        title="فتح وصل التوصيل PDF"
                        onClick={(e) => {
                          e.preventDefault();
                          void openLabels("noest", [o.noest!.tracking!]);
                        }}
                        className="num font-extrabold text-[var(--info-ink)] underline"
                      >
                        {o.noest.tracking}
                      </a>
                      <span>
                        ·{" "}
                        {o.noest.validated
                          ? "مُثبَّت ✓"
                          : // The French is kept on purpose: «prêt à expédier»
                            // is the literal label the admin must find in the
                            // Noest dashboard, so dropping it would make the
                            // instruction unfollowable.
                            "جاهز للشحن «prêt à expédier» — أكّديه في Noest"}
                      </span>
                    </div>
                  )}
                  {o.zr?.tracking && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-[11px] bg-[rgba(232,164,19,.12)] px-4 py-3 text-[.84rem] text-[var(--warn-ink)]">
                      <input
                        type="checkbox"
                        title="تحديد للطباعة"
                        checked={!!labelSel[`zr:${o.zr.tracking}`]}
                        onChange={(e) => toggleLabel(`zr:${o.zr!.tracking!}`, e.target.checked)}
                        className="h-[17px] w-[17px] flex-shrink-0 cursor-pointer accent-[#E8A413]"
                      />
                      <span>🟡 طرد ZR Express:</span>
                      <a
                        href="#"
                        title="فتح وصل التوصيل PDF"
                        onClick={(e) => {
                          e.preventDefault();
                          void openLabels("zr", [o.zr!.tracking!]);
                        }}
                        className="num font-extrabold text-[var(--warn-ink)] underline"
                      >
                        {o.zr.tracking}
                      </a>
                    </div>
                  )}
                  {o.linkedParcel?.package && (
                    <div className="mt-2.5 rounded-[11px] bg-[var(--card-2)] px-4 py-3 text-[.8rem] text-[var(--ink-2)]">
                      🔗 بيانات الطرد المربوط
                      {o.linkedParcel.package.productLabel && (
                        <> · 📦 {o.linkedParcel.package.productLabel}</>
                      )}
                      {o.linkedParcel.package.price != null && (
                        <> · 💰 COD {priceFmt(o.linkedParcel.package.price)}</>
                      )}
                      {o.linkedParcel.package.createdAt && (
                        <> · 🗓️ {fmtDate(o.linkedParcel.package.createdAt)}</>
                      )}
                    </div>
                  )}
                </div>

                <TrackStepper
                  o={o}
                  busy={!!busy[`track:${oid}`]}
                  onRefresh={() => refreshTracking(oid)}
                  onSwap={() => requestSwap(o)}
                />

                <div className={dimCls}>
                  {carrier ? (
                    o.deliveryLabel && (
                      <div className="mt-3 text-[.8rem] text-[var(--ink-2)]">
                        📝 اسم المنتج على الوصل:{" "}
                        <b className="text-foreground">{o.deliveryLabel}</b>
                        {o.parcelPrice != null && (
                          <>
                            {" "}
                            · 💰 سعر الطرد:{" "}
                            <b className="num text-foreground">
                              {priceFmt(o.parcelPrice)}
                            </b>
                          </>
                        )}
                      </div>
                    )
                  ) : (
                    <>
                      <div className="mt-3.5">
                        <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                          📝 اسم المنتج على وصل التوصيل{" "}
                          <span className="text-destructive">*</span>
                        </label>
                        <input
                          className={cn(inp, "px-3.5 py-[.55rem] text-[.85rem]")}
                          value={draft.note ?? o.deliveryLabel ?? ""}
                          placeholder="اتركيه فارغاً لاستخدام 'cosm' تلقائياً — لن يظهر الاسم الحقيقي"
                          onChange={(e) =>
                            setDrafts((d) => ({
                              ...d,
                              [oid]: { ...d[oid], note: e.target.value },
                            }))
                          }
                          onBlur={(e) => {
                            // Leaving this blank must never fall through to
                            // the real product name on the carrier's label —
                            // 'cosm' is the safe default (matches the
                            // create*Parcel fallback in trinkl functions).
                            const v = e.target.value.trim() || "cosm";
                            if (v === (o.deliveryLabel ?? "")) return;
                            patchOrder(oid, { deliveryLabel: v });
                            updateDocIn("orders", oid, { deliveryLabel: v }).catch(
                              (err) => console.error(err)
                            );
                          }}
                        />
                      </div>
                      <div className="mt-2.5">
                        <label className="mb-1.5 block text-[.74rem] font-extrabold text-[var(--ink-2)]">
                          💰 سعر جديد للطرد (اختياري)
                        </label>
                        <input
                          className={cn(inp, "px-3.5 py-[.55rem] text-[.85rem]")}
                          type="number"
                          min={0}
                          inputMode="numeric"
                          value={
                            draft.price ??
                            (o.parcelPrice != null ? String(o.parcelPrice) : "")
                          }
                          placeholder={`اتركيه فارغاً لإبقاء ${o.total != null ? o.total : o.subtotal} د.ج`}
                          onChange={(e) =>
                            setDrafts((d) => ({
                              ...d,
                              [oid]: { ...d[oid], price: e.target.value },
                            }))
                          }
                        />
                      </div>
                    </>
                  )}
                  <div className={`${rowActions} mt-3.5`}>
                    <a
                      className={btn("green", true)}
                      href={`https://wa.me/${waIntl(o.phone)}`}
                      target="_blank"
                    >
                      💬 واتساب
                    </a>
                    {!carrier && (
                      <button
                        type="button"
                        className={btn("gray", true)}
                        onClick={() => setEditItemsOrderId(oid)}
                      >
                        ✏️ تعديل المنتجات
                      </button>
                    )}
                    {!carrier &&
                      (Object.keys(CO) as CarrierKey[]).map((co) => {
                        const bright = !o.deliveryCompany || o.deliveryCompany === co;
                        const key = `parcel:${co}:${oid}`;
                        return (
                          <button
                            key={co}
                            type="button"
                            disabled={!!busy[key]}
                            title={
                              o.deliveryCompany === co
                                ? "اختيار الزبون"
                                : o.deliveryCompany
                                  ? `الزبون اختار ${CO[o.deliveryCompany as CarrierKey]?.name ?? o.deliveryCompany}`
                                  : ""
                            }
                            onClick={() => requestCreateParcel(co, o)}
                            className={btn("blue", true)}
                            style={{
                              background: CO[co].color,
                              ...(bright
                                ? {}
                                : { opacity: 0.38, filter: "grayscale(.5)" }),
                            }}
                          >
                            {busy[key]
                              ? "⏳ جاري الإنشاء..."
                              : `${CO[co].icon} طرد ${CO[co].name}`}
                          </button>
                        );
                      })}
                    {(() => {
                      const locked = o.fulfilled && isPastCancelWindow(o);
                      return (
                        <button
                          type="button"
                          className={btn("gray", true)}
                          disabled={!!busy[`reset:${oid}`] || locked}
                          title={
                            locked
                              ? `تم تأكيد الطرد لدى ${carrier ? CO[carrier].name : "شركة التوصيل"} ولم يعد قابلاً للإلغاء`
                              : undefined
                          }
                          onClick={() => toggleFulfilled(o)}
                        >
                          {busy[`reset:${oid}`]
                            ? "⏳ جاري الإلغاء..."
                            : o.fulfilled
                              ? "↩ تعليم كجديد"
                              : "✓ تم التنفيذ"}
                        </button>
                      );
                    })()}
                    <button
                      type="button"
                      className={btn("danger", true)}
                      onClick={() => delOrder(oid)}
                    >
                      حذف
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })}

      <ClosetOverlay open={closetOpen} onClose={() => setClosetOpen(false)} />

      <NewOrderModal
        open={newOrderOpen}
        onClose={() => setNewOrderOpen(false)}
        orders={orders}
        products={products}
        cache={cache}
        toast={toast}
      />

      <LinkOrderModal
        open={linkOrderOpen}
        onClose={() => setLinkOrderOpen(false)}
        products={products}
        cache={cache}
        toast={toast}
      />

      {editItemsOrderId &&
        (() => {
          const o = orders.find((x) => String(x.id) === editItemsOrderId);
          if (!o) return null;
          return (
            <EditItemsModal
              // Remount when a different order is opened so the picker's
              // initial cart snapshot (a lazy useState initializer, not an
              // effect) is recomputed from THAT order's items instead of
              // carrying over the previous one's local edits.
              key={editItemsOrderId}
              order={o}
              products={products}
              onClose={() => setEditItemsOrderId(null)}
              onSaved={(id, patch) => patchOrder(id, patch)}
              toast={toast}
            />
          );
        })()}
    </div>
  );
}
