import { useLayoutEffect, useRef } from "react";

/** What of the thread shows above the entry it is held at, in px: its padding at the top. */
const ABOVE = 24;

type Position = {
  thread: number;
  count: number;
  /** The entry kept at the top of the view, until the user scrolls. */
  held: Element | undefined;
  /** What the user scrolled to the bottom of the view, how far down the thread; kept there then. */
  bottom: number;
  /** Where the thread was last left scrolled to, and whether its end was in view. */
  top: number;
  atEnd: boolean;
};

/**
 * docs/ui.md#写信和往来: scrolls a thread like a chat. It opens at the entry `opening`, and stays there
 * as the box to answer in comes up below or opens. Once the user has scrolled, it is what they see at
 * the bottom that stays. An entry added at the end is gone to when it is the user's own (`mine`), or
 * when the end was in view. The entries are the first `count` children of the element with the ref.
 */
export function useThreadScroll({
  thread,
  count,
  opening,
  mine,
}: {
  /** What the thread is of: another one is opened afresh. */
  thread: number;
  count: number;
  opening: number;
  mine: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const position = useRef<Position>(undefined);

  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || count === 0) return;
    const was = position.current?.thread === thread ? position.current : undefined;
    const added = was !== undefined && count > was.count;
    if (was) was.count = count;
    if (was && !(added && (mine || was.atEnd))) return;
    const held = view.children[added ? count - 1 : opening];
    position.current = { thread, count, held, bottom: 0, top: view.scrollTop, atEnd: false };
    if (held) scroll(view, position.current, topOf(view, held));
  }, [thread, count, opening, mine]);

  const loaded = count > 0;
  useLayoutEffect(() => {
    const view = ref.current;
    if (!view || !loaded) return undefined;
    let height = view.clientHeight;
    const resized = new ResizeObserver(() => {
      const p = position.current;
      if (p) scroll(view, p, p.held ? topOf(view, p.held) : p.bottom - view.clientHeight);
      height = view.clientHeight;
    });
    resized.observe(view);
    const scrolled = () => {
      const p = position.current;
      // Not the user's when it is where this left it, or when a new size, which `resized` answers next,
      // has cut it.
      if (!p || view.clientHeight !== height || Math.abs(view.scrollTop - p.top) < 1) return;
      p.held = undefined;
      p.bottom = view.scrollTop + view.clientHeight;
      left(view, p);
    };
    view.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      resized.disconnect();
      view.removeEventListener("scroll", scrolled);
    };
  }, [loaded]);
  return ref;
}

/** How far to scroll for the entry to be at the top of the view; past the end, it stops there. */
function topOf(view: HTMLElement, entry: Element) {
  return view.scrollTop + entry.getBoundingClientRect().top - view.getBoundingClientRect().top - ABOVE;
}

function scroll(view: HTMLElement, position: Position, top: number) {
  view.scrollTop = top;
  left(view, position);
}

function left(view: HTMLElement, position: Position) {
  position.top = view.scrollTop;
  position.atEnd = view.scrollHeight - view.scrollTop - view.clientHeight < 8;
}
