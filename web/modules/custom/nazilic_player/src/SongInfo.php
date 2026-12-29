<?php

declare(strict_types=1);

namespace Drupal\nazilic_player;

use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\Entity\FieldableEntityInterface;
use Drupal\Core\File\FileUrlGeneratorInterface;
use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\file\FileInterface;
use Drupal\image\Entity\ImageStyle;
use Drupal\node\NodeInterface;

/**
 * Gathers what the players show about songs and albums.
 *
 * Every method adds what it used to the given cache metadata.
 */
final class SongInfo {

  use StringTranslationTrait;

  /**
   * The image style for backgrounds.
   */
  private const BACKGROUND_STYLE = '5_2_1300x520_focal_point_webp';

  public function __construct(private readonly FileUrlGeneratorInterface $fileUrlGenerator) {}

  /**
   * Gets the song's audio file.
   */
  public function audioFile(NodeInterface $song, CacheableMetadata $cache): ?FileInterface {
    $media = $this->reference($song, 'field_audio', $cache);
    $file = $media?->hasField('field_media_audio_file') ? $media->get('field_media_audio_file')->entity : NULL;
    if (!$file instanceof FileInterface) {
      return NULL;
    }
    $cache->addCacheableDependency($file);
    return $file;
  }

  /**
   * Gets the album's name after its collection's, as in "BARDS: Album".
   */
  public function albumName(NodeInterface $song, CacheableMetadata $cache): ?string {
    $album = $this->reference($song, 'field_vessel', $cache)?->label();
    $collection = $this->reference($song, 'field_collection', $cache)?->label();
    return $album && $collection ? "$collection: $album" : $album;
  }

  /**
   * Gets the address of a song's or album's image, cropped for the player.
   */
  public function background(FieldableEntityInterface $entity, CacheableMetadata $cache): ?string {
    $media = $this->reference($entity, 'field_image', $cache);
    $file = $media ? $this->reference($media, 'field_media_image', $cache) : NULL;
    $style = ImageStyle::load(self::BACKGROUND_STYLE);
    if (!$file instanceof FileInterface || !$style) {
      return NULL;
    }
    $cache->addCacheableDependency($style);
    return $this->fileUrlGenerator->transformRelative($style->buildUrl($file->getFileUri()));
  }

  /**
   * Gets the buttons to show: the Bandcamp page, if there is one.
   *
   * @param \Drupal\Core\Entity\FieldableEntityInterface $entity
   *   The song or album.
   * @param string $field
   *   The field that holds its product.
   * @param \Drupal\Core\Cache\CacheableMetadata $cache
   *   The cache metadata to add to.
   */
  public function links(FieldableEntityInterface $entity, string $field, CacheableMetadata $cache): array {
    $item = $this->reference($entity, $field, $cache);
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
  public function reference(FieldableEntityInterface $entity, string $field, CacheableMetadata $cache): ?FieldableEntityInterface {
    $target = $entity->hasField($field) ? $entity->get($field)->entity : NULL;
    if (!$target instanceof FieldableEntityInterface) {
      return NULL;
    }
    $access = $target->access('view', NULL, TRUE);
    $cache->addCacheableDependency($target)->addCacheableDependency($access);
    return $access->isAllowed() ? $target : NULL;
  }

}
