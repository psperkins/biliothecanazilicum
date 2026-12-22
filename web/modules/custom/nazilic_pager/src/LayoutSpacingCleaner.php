<?php

declare(strict_types=1);

namespace Drupal\nazilic_pager;

use Drupal\layout_builder\Section;

/**
 * Removes horizontal spacing classes from Layout Builder blocks.
 *
 * The theme's column sections provide the gutter, so side margins and padding
 * on individual blocks only push them out of line once the columns stack.
 * Vertical spacing is kept, as is padding on blocks with a visible box.
 */
final class LayoutSpacingCleaner {

  /**
   * Cleans one section in place.
   *
   * @return bool
   *   TRUE if anything changed.
   */
  public static function cleanSection(Section $section): bool {
    $changed = FALSE;

    $settings = $section->getLayoutSettings();
    if (!empty($settings['custom_classes']) && preg_match('/^layout_(two|three)col_section$/', $section->getLayoutId())) {
      $classes = self::filter($settings['custom_classes'], '/^[mp][se]-\d$/');
      if ($classes !== $settings['custom_classes']) {
        $section->setLayoutSettings(['custom_classes' => $classes] + $settings);
        $changed = TRUE;
      }
    }

    foreach ($section->getComponents() as $component) {
      $attributes = $component->get('component_attributes');
      if (is_array($attributes)) {
        $original = $attributes;
        // A background or border can also be an inline style on the block. Its
        // content's padding is then inside a visible box too.
        $boxed = self::isBoxed($attributes['block_attributes'] ?? []);
        foreach (['block_attributes', 'block_content_attributes'] as $key) {
          if (!empty($attributes[$key]['class'])) {
            $attributes[$key]['class'] = self::cleanClasses($attributes[$key]['class'], $boxed || self::isBoxed($attributes[$key]));
          }
        }
        if ($attributes !== $original) {
          $component->set('component_attributes', $attributes);
          $changed = TRUE;
        }
      }

      // The same margin, set through the Bootstrap Styles panel.
      $styles = $component->get('bootstrap_styles');
      if (preg_match('/^bs-m-\d$/', (string) ($styles['block_style']['margin']['class'] ?? ''))) {
        $styles['block_style']['margin']['class'] = '_none';
        $component->set('bootstrap_styles', $styles);
        $changed = TRUE;
      }
    }

    return $changed;
  }

  /**
   * Whether an element has a visible box, and so needs its padding.
   */
  private static function isBoxed(array $attributes): bool {
    return preg_match('/(^|\s)(bg-|border|alert|btn)/', $attributes['class'] ?? '')
      || preg_match('/(^|[;\s])(background|border)/', $attributes['style'] ?? '');
  }

  /**
   * Drops horizontal spacing from a class string.
   */
  private static function cleanClasses(string $classes, bool $boxed): string {
    $cleaned = self::filter($classes, $boxed ? '/^(m[sex]-\d|p[se]-0|w-100)$/' : '/^([mp][sex]-\d|w-100)$/');
    // All-round spacing keeps its vertical half.
    $cleaned = preg_replace('/(?<!\S)m-(\d)(?!\S)/', 'my-$1', $cleaned);
    return $boxed ? $cleaned : preg_replace('/(?<!\S)p-(\d)(?!\S)/', 'py-$1', $cleaned);
  }

  /**
   * Removes the classes that match a pattern.
   */
  private static function filter(string $classes, string $pattern): string {
    $list = preg_split('/\s+/', trim($classes));
    $kept = preg_grep($pattern, $list, PREG_GREP_INVERT);
    return count($kept) === count($list) ? $classes : implode(' ', $kept);
  }

}
