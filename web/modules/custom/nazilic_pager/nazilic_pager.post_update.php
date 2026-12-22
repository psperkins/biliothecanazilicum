<?php

/**
 * @file
 * Post update functions for Nazilic Pager.
 */

use Drupal\nazilic_pager\LayoutSpacingCleaner;

/**
 * Remove horizontal spacing classes from pages with their own layout.
 *
 * Shared layouts are config and are cleaned in config/sync. Pages that override
 * their layout keep a copy in the database, which config import can't reach.
 */
function nazilic_pager_post_update_clean_layout_override_spacing(): string {
  $cleaned = [];
  foreach (['node', 'taxonomy_term'] as $entity_type_id) {
    $storage = \Drupal::entityTypeManager()->getStorage($entity_type_id);
    $table = $entity_type_id . '__layout_builder__layout';
    if (!\Drupal::database()->schema()->tableExists($table)) {
      continue;
    }
    $ids = \Drupal::database()->select($table, 'l')
      ->fields('l', ['entity_id'])
      ->distinct()
      ->execute()
      ->fetchCol();

    foreach ($storage->loadMultiple($ids) as $entity) {
      $changed = FALSE;
      foreach ($entity->get('layout_builder__layout') as $item) {
        $changed = LayoutSpacingCleaner::cleanSection($item->section) || $changed;
      }
      if ($changed) {
        // Update in place: no new revision, and keep the changed date.
        $entity->setNewRevision(FALSE);
        $entity->setSyncing(TRUE);
        $entity->save();
        $cleaned[] = $entity_type_id . '/' . $entity->id();
      }
    }
  }

  return $cleaned
    ? 'Removed horizontal spacing classes from ' . count($cleaned) . ' layouts: ' . implode(', ', $cleaned)
    : 'No layout overrides needed cleaning.';
}
