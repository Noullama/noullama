// Wheel scrolling, smoothed: input accumulates into a target position and
// the scroller chases it with a spring each frame, so movement builds up,
// glides and settles instead of jumping notch by notch. Near an edge the
// target is allowed a little overshoot the position cannot follow, which
// reads as resistance, then springs back. Deltas are also scaled down
// (0.55x) so travel stays unhurried. The box that scrolls is the first one
// under the pointer that can actually scroll that way (or the page); a box
// that fits its content never captures the wheel, at an edge chaining stops
// instead of jumping the page, and editable fields only capture while
// focused. Ctrl + wheel (pinch zoom) and horizontal gestures are left alone.
const SCALE = 0.55;
const SPRING = 0.15;
const OVERSCROLL = 90;

type ScrollAnimation = { pos: number; target: number; raw: number; assigned: number; raf: number };

export function containScrollChaining() {
  const animations = new Map<Element, ScrollAnimation>();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const maxFor = (el: Element) => Math.max(0, el.scrollHeight - el.clientHeight);

  function tick(el: Element, anim: ScrollAnimation) {
    anim.raf = requestAnimationFrame(() => {
      // Locked (browser access disabled): freeze in place, no glide.
      if (document.documentElement.classList.contains('web-locked')) {
        animations.delete(el);
        return;
      }
      if (!el.isConnected) {
        animations.delete(el);
        return;
      }
      const max = maxFor(el);
      // Overshoot springs back into range once the input stops pushing it.
      if (anim.target < 0) anim.target += (0 - anim.target) * 0.25;
      else if (anim.target > max) anim.target += (max - anim.target) * 0.25;
      if (anim.target < 0 && anim.target > -0.5) anim.target = 0;
      else if (anim.target > max && anim.target < max + 0.5) anim.target = max;
      // Back in range: the unresisted target follows the resisted one again.
      if (anim.target >= 0 && anim.target <= max) anim.raw = anim.target;
      anim.pos += (anim.target - anim.pos) * SPRING;
      anim.assigned = Math.min(Math.max(anim.pos, 0), max);
      el.scrollTop = anim.assigned;
      // scrollTop assignment is clamped by the browser, so an overshooting
      // pos stays pinned at the edge (the resistance) until target returns.
      if (Math.abs(anim.target - anim.pos) > 0.5 || anim.target < 0 || anim.target > max) {
        tick(el, anim);
      } else {
        anim.assigned = Math.min(Math.max(anim.target, 0), max);
        el.scrollTop = anim.assigned;
        animations.delete(el);
        anim.raf = 0;
      }
    });
  }

  function springTo(el: Element, delta: number) {
    let anim = animations.get(el);
    if (!anim) {
      anim = { pos: el.scrollTop, target: el.scrollTop, raw: el.scrollTop, assigned: el.scrollTop, raf: 0 };
      animations.set(el, anim);
    }
    const max = maxFor(el);
    anim.raw += delta;
    // Resistance past the edges: only part of the raw overshoot is honoured,
    // so continued pushes keep approaching the cap instead of shrinking it.
    if (anim.raw < 0) anim.target = Math.max(anim.raw * 0.35, -OVERSCROLL);
    else if (anim.raw > max) anim.target = max + Math.min((anim.raw - max) * 0.35, OVERSCROLL);
    else anim.target = anim.raw;
    if (!anim.raf) tick(el, anim);
  }

  // Grabbing a scroller by its scrollbar, or with touch/pen, cancels its
  // animation; an ordinary mouse click inside it must not abort the glide.
  const onPointerDown = (event: PointerEvent) => {
    if (!(event.target instanceof Element)) return;
    for (const [el, anim] of animations) {
      const grabbing = event.pointerType !== 'mouse' ? el.contains(event.target) : event.target === el;
      if (grabbing) {
        cancelAnimationFrame(anim.raf);
        animations.delete(el);
      }
    }
  };

  // A scroll the spring did not assign itself (keyboard, programmatic
  // smooth scrolls, layout anchoring) wins over the spring.
  const onScroll = (event: Event) => {
    const el = event.target instanceof Element ? event.target : document.scrollingElement;
    const anim = el ? animations.get(el) : undefined;
    if (!anim || !el) return;
    if (Math.abs(el.scrollTop - anim.assigned) > 1) {
      cancelAnimationFrame(anim.raf);
      animations.delete(el);
    }
  };

  const onWheel = (event: WheelEvent) => {
    if (document.documentElement.classList.contains('web-locked')) return;
    if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const field = target.closest('input, textarea, [contenteditable="true"], .cm-editor');
    const active = document.activeElement;
    const fieldFocused = !!field && !!active && (active === field || field.contains(active));
    const dy = event.deltaY * (event.deltaMode === 1 ? 16 : 1) * SCALE;

    let scroller: Element | null = null;
    let node: Element | null = target;
    while (node && node !== document.body && node !== document.documentElement) {
      if (field && !fieldFocused && field.contains(node)) {
        node = node.parentElement;
        continue;
      }
      if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1) {
        scroller = node;
        break;
      }
      node = node.parentElement;
    }
    if (!scroller) {
      const page = document.scrollingElement;
      if (!page || page.scrollHeight <= page.clientHeight + 1) return;
      scroller = page;
    }

    const anim = animations.get(scroller);
    const current = anim ? anim.pos : scroller.scrollTop;
    const atTop = current <= 0;
    const atBottom = current >= maxFor(scroller) - 1;
    if ((event.deltaY < 0 && atTop) || (event.deltaY > 0 && atBottom)) {
      // At the edge with nothing in flight: contain (stop chaining) without
      // building up overshoot a later flick could release.
      if (!anim) {
        event.preventDefault();
        return;
      }
    }
    event.preventDefault();
    if (reduced.matches) {
      scroller.scrollTop += dy;
      return;
    }
    springTo(scroller, dy);
  };

  window.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('scroll', onScroll, true);
  return () => {
    window.removeEventListener('wheel', onWheel);
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('scroll', onScroll, true);
    for (const anim of animations.values()) cancelAnimationFrame(anim.raf);
    animations.clear();
  };
}
