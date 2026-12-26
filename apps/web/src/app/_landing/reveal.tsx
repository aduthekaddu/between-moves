'use client';

import { useEffect } from 'react';

/**
 * Elements marked data-reveal get data-inview once they cross into view, and elements marked
 * data-loops have data-onscreen for as long as they are in view. CSS does the rest: nothing is
 * tied to scroll position, and an endless animation stops when nobody can see it.
 */
export function RevealObserver() {
  useEffect(() => {
    const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-reveal]'));
    const loops = Array.from(document.querySelectorAll<HTMLElement>('[data-loops]'));
    const reviewing =
      process.env.NODE_ENV !== 'production' && new URLSearchParams(window.location.search).has('t');
    if (reviewing || !('IntersectionObserver' in window)) {
      targets.forEach((target) => target.setAttribute('data-inview', 'true'));
      loops.forEach((loop) => loop.setAttribute('data-onscreen', 'true'));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.setAttribute('data-inview', 'true');
          observer.unobserve(entry.target);
        }
      },
      { rootMargin: '0px 0px -12% 0px', threshold: 0.18 },
    );
    targets.forEach((target) => observer.observe(target));
    const onscreen = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        entry.target.toggleAttribute('data-onscreen', entry.isIntersecting);
      }
    });
    loops.forEach((loop) => onscreen.observe(loop));
    return () => {
      observer.disconnect();
      onscreen.disconnect();
    };
  }, []);
  return null;
}
