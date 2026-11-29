// What the desk shows while it reads (PRODUCT 9: skeleton cards), in the shape of what is coming.
import "../limits/limits.css";

export default function Loading() {
  return (
    <main className="shell limits desk" aria-busy="true">
      <section className="card skeleton-card" aria-label="Reading the desk">
        <p className="dm-source">Reading the desk from HSK Chain… · HSK Chain에서 데스크를 읽는 중…</p>
        <div className="skeleton-row" />
        <div className="skeleton-row" />
        <div className="skeleton-row short" />
      </section>
    </main>
  );
}
