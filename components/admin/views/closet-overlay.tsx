"use client";

// "خزانة" — a visual stock closet opened from the Orders tab. Products sit on
// eight wooden shelves (the owner's real closet) with their in-closet count
// (same closetFor() math as the Storage Counter tab). "+" records a purchase
// as `products.incoming[]`; confirming its arrival adds it to `products.stock`.
// Shelf numbers live on `products.shelf`. Both fields are new and optional —
// products without them simply sit on the "بدون رف" shelf. Products with none
// left stay visible, greyed out, so a purchase can be recorded on them.

import { useEffect, useMemo, useState } from "react";
import { productImages, type Product } from "@/lib/firebase";
import { updateDocIn } from "@/lib/admin";
import { useAdminStore } from "@/stores/admin-store";
import { closetFor, statsByProduct, EMPTY_STATS, type Stats } from "@/lib/storage-counter";
import { btn, transparent } from "@/components/admin/ui";
import { SHELF_COUNT_2026_12, CUTOUTS } from "@/lib/closet-seed";

type Incoming = { n: number; at: number };
type Filter = "all" | "way" | "empty";

const SHELVES = [1, 2, 3, 4, 5, 6, 7, 8];
const DAY = 864e5;
const WAIT_DAYS = 5;

const incomingOf = (p: Product): Incoming[] =>
  Array.isArray(p.incoming)
    ? (p.incoming as Incoming[]).filter((x) => x && Number(x.n) > 0)
    : [];
const shelfOf = (p: Product): number => {
  const s = Number(p.shelf);
  return s >= 1 && s <= 8 ? s : 0;
};
const titleOf = (p: Product) => String(p.title ?? p.name ?? "");
const daysWord = (d: number) => (d === 1 ? "يوم" : d === 2 ? "يومان" : `${d} أيام`);
const fmtDay = (t: number) =>
  new Date(t).toLocaleDateString("ar-DZ-u-nu-latn", { day: "numeric", month: "long" });

export function ClosetOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const products = useAdminStore((s) => s.products);
  const orders = useAdminStore((s) => s.orders);
  const toast = useAdminStore((s) => s.toast);

  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [detail, setDetail] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [addN, setAddN] = useState(1);
  const [arriving, setArriving] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  const stats = useMemo(() => statsByProduct(orders), [orders]);
  const statOf = (p: Product): Stats => stats[p.id] ?? EMPTY_STATS;
  const closetOf = (p: Product) => closetFor(Number(p.stock ?? 0), statOf(p));

  // Every product is on the closet. Ones with nothing left are greyed out and
  // sit at the end of their shelf, so "+" is always reachable to restock them.
  const onCloset = useMemo(() => {
    const isOut = (p: Product) =>
      closetFor(Number(p.stock ?? 0), stats[p.id] ?? EMPTY_STATS) === 0 ? 1 : 0;
    return products.slice().sort((x, y) => isOut(x) - isOut(y));
  }, [products, stats]);
  const anyShelf = products.some((p) => shelfOf(p) > 0);

  const visible = (p: Product) => {
    const s = q.trim().toLowerCase();
    if (s && !titleOf(p).toLowerCase().includes(s)) return false;
    if (filter === "way") return incomingOf(p).length > 0;
    if (filter === "empty") return closetOf(p) === 0;
    return true;
  };

  const totalItems = onCloset.reduce((a, p) => a + closetOf(p), 0);
  const totalWay = onCloset.reduce(
    (a, p) => a + incomingOf(p).reduce((b, x) => b + x.n, 0),
    0
  );

  const byId = (id: string | null) => products.find((p) => String(p.id) === id) ?? null;

  async function save(p: Product, patch: Partial<Product>, fail: string) {
    useAdminStore.setState((s) => ({
      products: s.products.map((x) => (String(x.id) === String(p.id) ? { ...x, ...patch } : x)),
    }));
    try {
      await updateDocIn("products", p.id, patch as Record<string, unknown>);
      return true;
    } catch (e) {
      console.error("[DS] closet save", e);
      toast(fail);
      return false;
    }
  }

  async function addPurchase() {
    const p = byId(adding);
    if (!p) return;
    const n = Math.max(1, Math.round(addN) || 1);
    setAdding(null);
    if (await save(p, { incoming: [...incomingOf(p), { n, at: Date.now() }] }, "فشل حفظ الشراء"))
      toast(`تم تسجيل ${n} قادمة`);
  }

  async function resolveArrival(kind: "yes" | "cancel") {
    const p = byId(arriving);
    setArriving(null);
    if (!p) return;
    const [first, ...rest] = incomingOf(p);
    if (!first) return;
    // closetFor() clamps at 0, so a product whose orders exceed its recorded
    // stock would swallow the arrival. Start from at least the units already
    // out, so the count really becomes closet + n as the dialog promises.
    const st = statOf(p);
    const base = Math.max(Number(p.stock ?? 0), st.sending + st.delivered + st.returned);
    const patch: Partial<Product> =
      kind === "yes"
        ? { stock: base + first.n, incoming: rest }
        : { incoming: rest };
    if (await save(p, patch, "فشل الحفظ"))
      toast(kind === "yes" ? `أُضيفت ${first.n} إلى المخزون` : "أُلغيت الطلبية");
  }

  async function runImport() {
    setBusy(true);
    let done = 0;
    for (const [id, [shelf, count]] of Object.entries(SHELF_COUNT_2026_12)) {
      const p = byId(id);
      if (!p) continue;
      const st = statOf(p);
      // closet = stock - sending - delivered - returned  →  solve for stock.
      const stock = count + st.sending + st.delivered + st.returned;
      if (await save(p, { stock, shelf }, "فشل استيراد بعض المنتجات")) done++;
    }
    setBusy(false);
    setImportOpen(false);
    toast(`تم ضبط ${done} منتجًا وفق عدّ الرفوف`);
  }

  if (!open) return null;

  const d = byId(detail);
  const a = byId(arriving);
  const ad = byId(adding);

  const shelfBlocks = [...SHELVES, 0]
    .map((s) => ({ s, items: onCloset.filter((p) => shelfOf(p) === s && visible(p)) }))
    .filter((b) => b.items.length);

  return (
    <div
      className="fixed inset-0 z-[400] overflow-y-auto bg-[var(--bg)] text-foreground"
      dir="rtl"
      role="dialog"
      aria-modal="true"
      aria-label="خزانة"
    >
      <div className="sticky top-0 z-10 border-b border-border bg-[var(--bg)]/95 px-4 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-[1240px] flex-wrap items-center gap-3">
          <h2 className="m-0 text-[1.5rem] font-extrabold">🗄️ خزانة</h2>
          <span className="text-[.85rem] text-[var(--ink-3)]">
            <b className="num text-[var(--rose)]">{totalItems}</b> قطعة في الخزانة ·{" "}
            <b className="num text-[var(--rose)]">{totalWay}</b> في الطريق
          </span>
          <button type="button" className={`${btn("gray", true)} ms-auto`} onClick={onClose}>
            ✕ إغلاق
          </button>
        </div>
        <div className="mx-auto mt-3 flex max-w-[1240px] flex-wrap gap-2">
          <input
            className="min-w-[200px] flex-1 rounded-full border-[1.5px] border-input bg-[var(--card-2)] px-4 py-[.55rem] text-[16px] text-foreground outline-none placeholder:text-[var(--ink-3)] focus:border-[var(--rose)]"
            placeholder="ابحث عن منتج..."
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {(
            [
              ["all", "الكل"],
              ["way", "في الطريق"],
              ["empty", "نفد من الخزانة"],
            ] as [Filter, string][]
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
              className={btn(filter === k ? "rose" : "gray", true)}
            >
              {label}
            </button>
          ))}
          {!anyShelf && (
            <button type="button" className={btn("blue", true)} onClick={() => setImportOpen(true)}>
              ⬇️ استيراد عدّ الرفوف
            </button>
          )}
        </div>
      </div>

      <div className="mx-auto max-w-[1240px] px-3 pb-16 pt-4">
        <div className="rounded-[10px] bg-[linear-gradient(90deg,#3e220e,#5a3519_5%,#5a3519_95%,#3e220e)] px-3 pb-[2px] pt-3 shadow-[0_18px_40px_rgba(40,20,5,.35)]">
          {shelfBlocks.length === 0 && (
            <p className="px-4 py-10 text-center text-[#e8cfae]">
              {onCloset.length ? "لا يوجد منتج مطابق." : "لا توجد منتجات بعد."}
            </p>
          )}
          {shelfBlocks.map(({ s, items }) => (
            <section
              key={s}
              className="relative mb-3 rounded bg-[linear-gradient(#24130a,#43260f_30%,#55311a)] pt-7"
            >
              <h3 className="absolute start-3 top-1.5 m-0 text-[.8rem] font-medium text-[#e8cfae]">
                {s ? `الرف ${s}` : "بدون رف"} ·{" "}
                <span className="num">{items.reduce((x, p) => x + closetOf(p), 0)}</span> قطعة
              </h3>
              <div className="flex flex-wrap bg-[repeating-linear-gradient(to_bottom,transparent_0_168px,#a7734a_168px,#7d4f2b_176px,#5a3519_182px)] px-2">
                {items.map((p) => (
                  <ShelfItem
                    key={p.id}
                    p={p}
                    count={closetOf(p)}
                    incoming={incomingOf(p)}
                    now={now}
                    onOpen={() => setDetail(String(p.id))}
                    onAdd={() => {
                      setAddN(1);
                      setAdding(String(p.id));
                    }}
                    onArrive={() => setArriving(String(p.id))}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
        <p className="mt-3 text-[.8rem] text-[var(--ink-3)]">
          الرقم = الكمية في الخزانة (المخزون − قيد الشحن − تم التسليم). المنتجات الرمادية نفدت. اضغط + لتسجيل شراء جديد، وأكّد
          وصوله عندما يصل لتُضاف الكمية إلى المخزون.
        </p>
      </div>

      {/* product detail */}
      {d && (
        <Modal onClose={() => setDetail(null)}>
          <div className="flex gap-4">
            <Pic p={d} big />
            <div className="min-w-0 flex-1">
              <h4 className="m-0 mb-1 text-[1.05rem] font-extrabold leading-snug">{titleOf(d)}</h4>
              <div className="num text-[2rem] font-extrabold leading-none text-[var(--rose)]">
                {closetOf(d)} <span className="text-[1rem]">قطعة</span>
              </div>
              <p className="mt-2 text-[.8rem] text-[var(--ink-3)]">
                المخزون الكلي <span className="num">{Number(d.stock ?? 0)}</span> · قيد الشحن{" "}
                <span className="num">{statOf(d).sending}</span> · تم التسليم{" "}
                <span className="num">{statOf(d).delivered}</span>
              </p>
              {incomingOf(d).length > 0 && (
                <p className="mt-1 text-[.8rem] text-[var(--ink-2)]">
                  {incomingOf(d)
                    .map((x) => `${x.n} بتاريخ ${fmtDay(x.at)}`)
                    .join(" · ")}{" "}
                  — لم تصل بعد
                </p>
              )}
            </div>
          </div>
          <label className="mt-4 flex items-center gap-2 text-[.85rem]">
            الرف:
            <select
              className="rounded-lg border border-input bg-[var(--card-2)] px-2 py-1.5 text-[16px]"
              value={shelfOf(d)}
              onChange={(e) => void save(d, { shelf: Number(e.target.value) || null }, "فشل حفظ الرف")}
            >
              <option value={0}>بدون رف</option>
              {SHELVES.map((s) => (
                <option key={s} value={s}>
                  الرف {s}
                </option>
              ))}
            </select>
          </label>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              className={btn("rose", true)}
              onClick={() => {
                setDetail(null);
                setAddN(1);
                setAdding(String(d.id));
              }}
            >
              ➕ تسجيل شراء
            </button>
            <a
              className={btn("gray", true)}
              href={`/product/${encodeURIComponent(String(d.id))}`}
              target="_blank"
              rel="noopener"
            >
              فتح في الموقع
            </a>
            <button type="button" className={btn("gray", true)} onClick={() => setDetail(null)}>
              إغلاق
            </button>
          </div>
        </Modal>
      )}

      {/* new purchase */}
      {ad && (
        <Modal onClose={() => setAdding(null)}>
          <h4 className="m-0 mb-2 text-[1.2rem] font-extrabold">شراء جديد</h4>
          <p className="mb-3 text-[.9rem]">{titleOf(ad)}</p>
          <div className="mb-3 flex gap-2">
            <button
              type="button"
              className="h-12 w-12 rounded-[10px] border border-input text-[1.4rem]"
              onClick={() => setAddN((n) => Math.max(1, n - 1))}
              aria-label="أقل"
            >
              −
            </button>
            <input
              type="number"
              inputMode="numeric"
              min={1}
              value={addN}
              autoFocus
              onChange={(e) => setAddN(Number(e.target.value))}
              onKeyDown={(e) => e.key === "Enter" && void addPurchase()}
              className="num h-12 w-24 rounded-[10px] border border-input bg-[var(--card-2)] text-center text-[1.2rem]"
              aria-label="الكمية المشتراة"
            />
            <button
              type="button"
              className="h-12 w-12 rounded-[10px] border border-input text-[1.4rem]"
              onClick={() => setAddN((n) => n + 1)}
              aria-label="أكثر"
            >
              +
            </button>
          </div>
          <p className="mb-4 text-[.8rem] text-[var(--ink-3)]">
            ستظهر «قادمة» على الرف حتى تؤكد وصولها (حوالي {WAIT_DAYS} أيام).
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn("rose", true)} onClick={() => void addPurchase()}>
              إضافة الشراء
            </button>
            <button type="button" className={btn("gray", true)} onClick={() => setAdding(null)}>
              إلغاء
            </button>
          </div>
        </Modal>
      )}

      {/* arrival */}
      {a && incomingOf(a)[0] && (
        <Modal onClose={() => setArriving(null)}>
          <h4 className="m-0 mb-2 text-[1.2rem] font-extrabold">هل وصلت الطلبية؟</h4>
          <p className="mb-1 text-[.9rem]">{titleOf(a)}</p>
          <div className="num my-2 text-[2.4rem] font-extrabold leading-none text-[var(--rose)]">
            +{incomingOf(a)[0].n}
          </div>
          <p className="mb-4 text-[.8rem] text-[var(--ink-3)]">
            تاريخ الشراء: {fmtDay(incomingOf(a)[0].at)}
            {incomingOf(a).length > 1 && ` · ${incomingOf(a).length - 1} طلبيات أخرى بعدها`}. في الخزانة:{" "}
            <span className="num">{closetOf(a)}</span> ←{" "}
            <span className="num">{closetOf(a) + incomingOf(a)[0].n}</span> بعد التأكيد.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={btn("green", true)} onClick={() => void resolveArrival("yes")}>
              نعم، أضف للمخزون
            </button>
            <button type="button" className={btn("gray", true)} onClick={() => setArriving(null)}>
              ليس بعد
            </button>
            <button
              type="button"
              className="cursor-pointer bg-transparent text-[.8rem] text-[var(--ink-3)] underline"
              onClick={() => void resolveArrival("cancel")}
            >
              إلغاء هذه الطلبية
            </button>
          </div>
        </Modal>
      )}

      {/* one-time import of the 12–13 Dec shelf count */}
      {importOpen && (
        <Modal onClose={() => !busy && setImportOpen(false)}>
          <h4 className="m-0 mb-2 text-[1.2rem] font-extrabold">استيراد عدّ الرفوف</h4>
          <p className="mb-4 text-[.9rem] leading-relaxed">
            سيتم ضبط «في المحل» لـ <b className="num">{Object.keys(SHELF_COUNT_2026_12).length}</b> منتجًا
            حسب عدّ الرفوف (12–13 ديسمبر) وتحديد رف كل منتج. يُعاد حساب «الكمية الأساسية» تلقائيًا
            بإضافة الطلبات قيد الشحن والمسلّمة، لذلك تتغيّر قيمها الحالية في عداد المخزون.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn("rose", true)} disabled={busy} onClick={() => void runImport()}>
              {busy ? "⏳ جاري الاستيراد..." : "استيراد الآن"}
            </button>
            <button type="button" className={btn("gray", true)} disabled={busy} onClick={() => setImportOpen(false)}>
              إلغاء
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function ShelfItem({
  p,
  count,
  incoming,
  now,
  onOpen,
  onAdd,
  onArrive,
}: {
  p: Product;
  count: number;
  incoming: Incoming[];
  now: number;
  onOpen: () => void;
  onAdd: () => void;
  onArrive: () => void;
}) {
  const way = incoming.reduce((a, x) => a + x.n, 0);
  const left = incoming.length ? WAIT_DAYS - Math.floor((now - incoming[0].at) / DAY) : 0;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && onOpen()}
      className="group relative flex h-[182px] w-[112px] cursor-pointer flex-col items-center justify-end px-0.5 pb-[14px] text-[#f6e7d2]"
      aria-label={`${titleOf(p)}، ${count} قطعة`}
    >
      <span className={count ? "" : "opacity-50 grayscale"}>
        <Pic p={p} />
      </span>
      <span
        className={`num absolute left-1 top-1.5 grid h-[26px] min-w-[30px] place-items-center rounded-full px-1.5 text-[.85rem] font-extrabold text-white shadow ${
          count ? "bg-[#e0742b]" : "bg-[#7a6350]"
        }`}
      >
        {count}
      </span>
      <button
        type="button"
        aria-label="تسجيل شراء"
        onClick={(e) => {
          e.stopPropagation();
          onAdd();
        }}
        className="absolute start-0.5 top-1 z-[2] grid h-[34px] w-[34px] place-items-center rounded-full bg-[#fffaf3] text-[1.4rem] font-extrabold leading-none text-[#2a1d12] opacity-90 shadow"
      >
        +
      </button>
      {way > 0 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onArrive();
          }}
          className={`absolute bottom-[46px] left-1/2 z-[2] -translate-x-1/2 whitespace-nowrap rounded-full px-2.5 py-1 text-[.72rem] font-extrabold shadow ${
            left <= 0 ? "animate-pulse bg-[#e5484d] text-white" : "bg-[#f5c542] text-[#2a1d12]"
          }`}
        >
          {left <= 0 ? `وصلت ${way}؟ اضغط للتأكيد` : `${way} قادمة · ${daysWord(left)}`}
        </button>
      )}
      <span
        className={`line-clamp-2 h-[30px] max-w-[108px] overflow-hidden pt-1 text-center text-[.7rem] leading-tight ${
          count ? "" : "opacity-70"
        }`}
      >
        {titleOf(p)}
      </span>
    </div>
  );
}

function Pic({ p, big = false }: { p: Product; big?: boolean }) {
  const cut = CUTOUTS.has(String(p.id));
  const src = cut ? `/closet/${p.id}.webp` : productImages(p)[0] || transparent();
  const box = big ? "h-[150px] w-[120px]" : "h-[124px] w-[100px]";
  return (
    <span className={`relative flex ${box} flex-shrink-0 items-end justify-center`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        loading="lazy"
        onError={(e) => {
          e.currentTarget.src = transparent();
        }}
        className={
          cut
            ? "max-h-full max-w-[92%] object-contain drop-shadow-[3px_4px_3px_rgba(0,0,0,.55)] transition-transform group-hover:-translate-y-[3px]"
            : "h-[92px] w-[92px] rounded-[10px] object-cover shadow-[3px_4px_6px_rgba(0,0,0,.5)]"
        }
      />
    </span>
  );
}

function Modal({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      className="fixed inset-0 z-[410] grid place-items-center bg-[rgba(20,10,4,.6)] p-4"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="w-full max-w-[440px] rounded-[16px] border border-border bg-card p-5 shadow-[0_20px_50px_rgba(0,0,0,.4)]">
        {children}
      </div>
    </div>
  );
}
