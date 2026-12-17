interface ReadingPosition {
  top: number;
  seq?: number;
  inset?: number;
  folded?: boolean;
}

/** Scroll intent belongs to the open conversation, not to a particular DOM
 * node. On phones a perfectly valid page may arrive while its pane is hidden. */
export class TimelineScroll {
  private pane?: HTMLElement;
  private resize?: ResizeObserver;
  private lastTop = 0;
  private pending = false;
  // No explicit position means follow the newest message.
  private reading?: ReadingPosition;
  private target?: number;

  reset(): void {
    this.detach();
    this.reading = undefined;
    this.target = undefined;
  }

  detach(): void {
    this.capture();
    this.resize?.disconnect();
    this.resize = undefined;
    this.pane = undefined;
  }

  bind(pane: HTMLElement): void {
    this.detach();
    this.pane = pane;
    this.restore();
    if (typeof ResizeObserver === 'undefined') return;
    this.resize = new ResizeObserver(() => {
      if (this.pane === pane) this.visible();
    });
    this.resize.observe(pane);
  }

  /** Call before hiding or replacing the rows. Keep the top visible message
   * and its offset, even if a previous page is inserted above it. */
  capture(): void {
    const pane = this.pane;
    if (!pane?.isConnected || !pane.clientHeight || this.pending || this.target !== undefined) return;
    if (pane.scrollTop !== this.lastTop) this.scrolled(pane);
    if (!this.reading) return;
    this.reading = { top: pane.scrollTop };
    const rows = pane.querySelector('#ai-tl-rows')?.children;
    if (!rows?.length) return;
    const top = pane.getBoundingClientRect().top;
    // Only inspect a handful of rectangles, even after many pages of history.
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid]!.getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    // An activity group or a turn divider may precede the first message.
    // Use a nearby stable sequence rather than an index into the old page.
    const first = rows[lo];
    const row = (first?.hasAttribute('data-seq') ? first : rows[lo + 1]) as HTMLElement | undefined;
    if (row?.dataset.seq && Number.isFinite(Number(row.dataset.seq))) {
      this.reading.seq = Number(row.dataset.seq);
      this.reading.inset = row.getBoundingClientRect().top - top;
      this.reading.folded = row.hasAttribute('data-folded-seqs');
    }
  }

  /** Scroll events from zero-height and replaced panes must never select the
   * oldest message or trigger a request for another history page. */
  scrolled(pane: HTMLElement): number {
    if (pane !== this.pane || !pane.isConnected || !pane.clientHeight || this.pending) return 0;
    const delta = pane.scrollTop - this.lastTop;
    if (!delta) return 0;
    this.lastTop = pane.scrollTop;
    const gap = pane.scrollHeight - pane.clientHeight - pane.scrollTop;
    this.reading = gap <= 24 || pane.scrollHeight <= pane.clientHeight ? undefined : { top: pane.scrollTop };
    return delta;
  }

  /** A soft keyboard, a question card or a change of orientation can resize
   * the viewport. Only follow the bottom if the reader was already there. */
  visible(): void {
    if (!this.pane?.clientHeight || this.pending || !this.reading) this.restore();
  }

  latest(): void {
    this.reading = undefined;
    this.target = undefined;
    this.restore();
  }

  jump(seq: number): void {
    this.target = seq;
    this.restore();
  }

  restore(): void {
    const pane = this.pane;
    if (!pane?.isConnected || !pane.clientHeight) {
      this.pending = true;
      return;
    }
    this.pending = false;
    if (this.target !== undefined) {
      const seq = this.target;
      let best: HTMLElement | undefined;
      let distance = Infinity;
      for (const row of pane.querySelectorAll<HTMLElement>('.ev[data-seq], .chat-entry[data-seq]')) {
        const delta = Math.abs(Number(row.dataset.seq) - seq);
        if (delta < distance) { best = row; distance = delta; }
      }
      if (!best) return;
      this.target = undefined;
      best.scrollIntoView({ block: 'center' });
      best.classList.add('flash');
      window.setTimeout(() => best?.classList.remove('flash'), 2600);
      this.reading = { top: pane.scrollTop };
    } else if (this.reading) {
      const { seq, inset, top } = this.reading;
      const row = seq === undefined ? null : pane.querySelector<HTMLElement>(`#ai-tl-rows > [data-seq="${seq}"]`);
      // A completed turn replaces inline progress messages with a single
      // disclosure. A reader on one of those messages should see its summary.
      const anchor = row ?? (seq === undefined ? null : pane.querySelector<HTMLElement>(`#ai-tl-rows > [data-folded-seqs~="${seq}"]`));
      const folded = !this.reading.folded && anchor?.dataset.foldedSeqs && !anchor.hasAttribute('open');
      pane.scrollTop = anchor && inset !== undefined
        ? pane.scrollTop + anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top - (folded ? 0 : inset)
        : top;
    } else {
      pane.scrollTop = pane.scrollHeight;
    }
    this.lastTop = pane.scrollTop;
    document.getElementById('ai-to-bottom')?.classList.toggle('hidden', pane.scrollHeight - pane.clientHeight - pane.scrollTop < 160);
  }
}
