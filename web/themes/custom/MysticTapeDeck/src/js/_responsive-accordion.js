/* global Drupal */

// * Accordions inside [data-accordion-open-md] start open from the md
// * breakpoint up and closed below it. The stylesheet shows them as open until
// * this runs, so the page doesn't jump on wide screens.
Drupal.behaviors.mtdResponsiveAccordion = {
  attach(context) {
    const isWide = window.matchMedia('(min-width: 768px)').matches;
    for (const el of context.querySelectorAll('[data-accordion-open-md]')) {
      if (isWide) {
        for (const panel of el.querySelectorAll('.accordion-collapse')) {
          panel.classList.add('show');
        }
        for (const button of el.querySelectorAll('.accordion-button')) {
          button.classList.remove('collapsed');
          button.setAttribute('aria-expanded', 'true');
        }
      }
      // Hand over to Bootstrap, and don't reset it if behaviors run again.
      el.removeAttribute('data-accordion-open-md');
    }
  },
};
