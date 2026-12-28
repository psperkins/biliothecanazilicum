<?php

declare(strict_types=1);

namespace Drupal\nazilic_player\Plugin\Field\FieldFormatter;

use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\Entity\FieldableEntityInterface;
use Drupal\Core\Field\Attribute\FieldFormatter;
use Drupal\Core\Field\FieldDefinitionInterface;
use Drupal\Core\Field\FieldItemListInterface;
use Drupal\Core\Field\Plugin\Field\FieldFormatter\EntityReferenceFormatterBase;
use Drupal\Core\File\FileUrlGeneratorInterface;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\Core\Url;
use Drupal\file\FileInterface;
use Drupal\image\Entity\ImageStyle;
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
   * The image style for the background.
   */
  private const BACKGROUND_STYLE = '5_2_1300x520_focal_point_webp';

  /**
   * The waveform storage.
   */
  private WaveformStorage $waveforms;

  /**
   * The file URL generator.
   */
  private FileUrlGeneratorInterface $fileUrlGenerator;

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container, array $configuration, $plugin_id, $plugin_definition) {
    $instance = parent::create($container, $configuration, $plugin_id, $plugin_definition);
    $instance->waveforms = $container->get(WaveformStorage::class);
    $instance->fileUrlGenerator = $container->get('file_url_generator');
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
        '#album' => $this->albumName($song, $cache),
        '#audio_url' => $file->createFileUrl(),
        '#mime_type' => $file->getMimeType(),
        '#background_url' => $this->background($song, $cache),
        '#links' => $this->links($song, $cache),
        '#settings' => $settings,
        '#attached' => ['library' => ['nazilic_player/player']],
      ];
      $cache->applyTo($elements[$delta]);
    }
    return $elements;
  }

  /**
   * Gets the album's name after its collection's, as in "BARDS: Album".
   */
  private function albumName(NodeInterface $song, CacheableMetadata $cache): ?string {
    $album = $this->reference($song, 'field_vessel', $cache)?->label();
    $collection = $this->reference($song, 'field_collection', $cache)?->label();
    return $album && $collection ? "$collection: $album" : $album;
  }

  /**
   * Gets the address of the song's image, cropped for the player.
   */
  private function background(NodeInterface $song, CacheableMetadata $cache): ?string {
    $media = $this->reference($song, 'field_image', $cache);
    $file = $media ? $this->reference($media, 'field_media_image', $cache) : NULL;
    $style = ImageStyle::load(self::BACKGROUND_STYLE);
    if (!$file instanceof FileInterface || !$style) {
      return NULL;
    }
    $cache->addCacheableDependency($style);
    return $this->fileUrlGenerator->transformRelative($style->buildUrl($file->getFileUri()));
  }

  /**
   * Gets the buttons to show: the song's Bandcamp page, if it has one.
   */
  private function links(NodeInterface $song, CacheableMetadata $cache): array {
    $item = $this->reference($song, 'field_bandcamp_product', $cache);
    $product = $item ? $this->reference($item, 'paragraphs', $cache) : NULL;
    if (!$product || !$product->hasField('field_product_url') || $product->get('field_product_url')->isEmpty()) {
      return [];
    }
    $link = $product->get('field_product_url')->first();
    return [
      [
        'url' => $link->getUrl()->toString(),
        'title' => $link->title ?: $this->t('Buy on Bandcamp'),
      ],
    ];
  }

  /**
   * Loads the first entity in a reference field, if visitors can see it.
   */
  private function reference(FieldableEntityInterface $entity, string $field, CacheableMetadata $cache): ?FieldableEntityInterface {
    $target = $entity->hasField($field) ? $entity->get($field)->entity : NULL;
    if (!$target instanceof FieldableEntityInterface) {
      return NULL;
    }
    $access = $target->access('view', NULL, TRUE);
    $cache->addCacheableDependency($target)->addCacheableDependency($access);
    return $access->isAllowed() ? $target : NULL;
  }

}
