// What the Limits screen shows while it reads the vault (PRODUCT 9: a skeleton), in the shape of what is coming.
export default function Loading() {
  return (
    <main className="shell limits" aria-busy="true">
      <section className="card skeleton-card" aria-label="Reading the vault">
        <p className="dm-source">Reading the vault from HSK Chain… · HSK Chain에서 금고를 읽는 중…</p>
        <div className="skeleton-row" />
        <div className="skeleton-row" />
        <div className="skeleton-row short" />
      </section>
    </main>
  );
}
