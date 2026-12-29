<?php

declare(strict_types=1);

namespace Drupal\nazilic_player\Plugin\Field\FieldFormatter;

use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\Field\Attribute\FieldFormatter;
use Drupal\Core\Field\FieldDefinitionInterface;
use Drupal\Core\Field\FieldItemListInterface;
use Drupal\Core\Field\Plugin\Field\FieldFormatter\EntityReferenceFormatterBase;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\Core\Url;
use Drupal\file\FileInterface;
use Drupal\nazilic_player\SongInfo;
use Drupal\nazilic_player\WaveformStorage;
use Drupal\node\NodeInterface;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * Shows a song's audio file in the waveform player.
 */
#[FieldFormatter(
  id: 'nazilic_player',
  label: new TranslatableMarkup('Song player'),
  field_types: ['entity_reference'],
)]
final class SongPlayerFormatter extends EntityReferenceFormatterBase {

  /**
   * The waveform storage.
   */
  private WaveformStorage $waveforms;

  /**
   * The song information service.
   */
  private SongInfo $songInfo;

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container, array $configuration, $plugin_id, $plugin_definition) {
    $instance = parent::create($container, $configuration, $plugin_id, $plugin_definition);
    $instance->waveforms = $container->get(WaveformStorage::class);
    $instance->songInfo = $container->get(SongInfo::class);
    return $instance;
  }

  /**
   * {@inheritdoc}
   */
  public static function isApplicable(FieldDefinitionInterface $field_definition): bool {
    return $field_definition->getTargetEntityTypeId() === 'node' && $field_definition->getName() === 'field_audio';
  }

  /**
   * {@inheritdoc}
   */
  public function viewElements(FieldItemListInterface $items, $langcode): array {
    $elements = [];
    $song = $items->getEntity();
    if (!$song instanceof NodeInterface || $song->isNew()) {
      return $elements;
    }

    foreach ($this->getEntitiesToView($items, $langcode) as $delta => $media) {
      $file = $media->hasField('field_media_audio_file') ? $media->get('field_media_audio_file')->entity : NULL;
      if (!$file instanceof FileInterface) {
        continue;
      }
      $cache = (new CacheableMetadata())
        ->addCacheableDependency($song)
        ->addCacheableDependency($media)
        ->addCacheableDependency($file);

      $waveform = $this->waveforms->load($file);
      $settings = [
        'playsUrl' => Url::fromRoute('nazilic_player.plays', ['node' => $song->id()])->toString(),
        'duration' => $waveform['duration'] ?? NULL,
        'peaks' => $waveform['peaks'] ?? NULL,
      ];
      if (!$waveform) {
        // The first editor to open the page works out the waveform for everyone.
        $access = $song->access('update', NULL, TRUE);
        $cache->addCacheableDependency($access)->addCacheContexts(['user.permissions']);
        if ($access->isAllowed()) {
          $settings['waveformUrl'] = Url::fromRoute('nazilic_player.waveform', ['node' => $song->id()])->toString();
          $settings['tokenUrl'] = Url::fromRoute('system.csrftoken')->toString();
          $settings['file'] = (int) $file->id();
        }
      }

      $elements[$delta] = [
        '#theme' => 'nazilic_player',
        '#title' => $song->label(),
        '#album' => $this->songInfo->albumName($song, $cache),
        '#audio_url' => $file->createFileUrl(),
        '#mime_type' => $file->getMimeType(),
        '#background_url' => $this->songInfo->background($song, $cache),
        '#links' => $this->songInfo->links($song, 'field_bandcamp_product', $cache),
        '#settings' => $settings,
        '#attached' => ['library' => ['nazilic_player/player']],
      ];
      $cache->applyTo($elements[$delta]);
    }
    return $elements;
  }

}
