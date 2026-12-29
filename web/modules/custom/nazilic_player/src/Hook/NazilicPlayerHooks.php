<?php

declare(strict_types=1);

namespace Drupal\nazilic_player\Hook;

use Drupal\Core\Entity\Display\EntityViewDisplayInterface;
use Drupal\Core\Entity\EntityInterface;
use Drupal\Core\Hook\Attribute\Hook;
use Drupal\Core\Render\Element;
use Drupal\file\FileInterface;
use Drupal\nazilic_player\PlayCounter;
use Drupal\nazilic_player\WaveformStorage;
use Drupal\node\NodeInterface;

/**
 * Hook implementations for the Nazilic Player module.
 */
final class NazilicPlayerHooks {

  public function __construct(
    private readonly PlayCounter $counter,
    private readonly WaveformStorage $waveforms,
  ) {}

  /**
   * Implements hook_theme().
   */
  #[Hook('theme')]
  public function theme(): array {
    $variables = [
      'title' => NULL,
      'album' => NULL,
      'audio_url' => NULL,
      'mime_type' => NULL,
      'background_url' => NULL,
      'links' => [],
      'settings' => [],
    ];
    return [
      'nazilic_player' => ['variables' => $variables],
      'nazilic_playlist' => ['variables' => $variables + ['tracks' => []]],
    ];
  }

  /**
   * Implements hook_ENTITY_TYPE_view_alter() for nodes.
   *
   * Songs with their own audio don't need the SoundCloud player as well.
   */
  #[Hook('node_view_alter')]
  public function nodeViewAlter(array &$build, NodeInterface $node, EntityViewDisplayInterface $display): void {
    if (!$node->hasField('field_audio') || $node->get('field_audio')->isEmpty() || !isset($build['_layout_builder'])) {
      return;
    }
    foreach (Element::children($build['_layout_builder']) as $section) {
      foreach (Element::children($build['_layout_builder'][$section]) as $region) {
        foreach (Element::children($build['_layout_builder'][$section][$region]) as $uuid) {
          $plugin_id = $build['_layout_builder'][$section][$region][$uuid]['#plugin_id'] ?? '';
          if (str_starts_with($plugin_id, 'field_block:node:') && str_ends_with($plugin_id, ':field_soundcloud_track')) {
            $build['_layout_builder'][$section][$region][$uuid]['#access'] = FALSE;
          }
        }
      }
    }
  }

  /**
   * Implements hook_ENTITY_TYPE_delete() for nodes.
   */
  #[Hook('node_delete')]
  public function nodeDelete(EntityInterface $node): void {
    if ($node instanceof NodeInterface) {
      $this->counter->delete($node);
    }
  }

  /**
   * Implements hook_ENTITY_TYPE_delete() for files.
   */
  #[Hook('file_delete')]
  public function fileDelete(EntityInterface $file): void {
    if ($file instanceof FileInterface) {
      $this->waveforms->delete($file);
    }
  }

}
