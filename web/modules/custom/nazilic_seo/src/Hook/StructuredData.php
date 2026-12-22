<?php

declare(strict_types=1);

namespace Drupal\nazilic_seo\Hook;

use Drupal\Component\Serialization\Json;
use Drupal\Component\Utility\Html;
use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Entity\FieldableEntityInterface;
use Drupal\Core\Hook\Attribute\Hook;
use Drupal\Core\Render\Markup;
use Drupal\Core\Routing\RouteMatchInterface;
use Drupal\node\NodeInterface;
use Drupal\taxonomy\TermInterface;

/**
 * Describes songs and albums to search engines with schema.org JSON-LD.
 */
final class StructuredData {

  public function __construct(
    private readonly EntityTypeManagerInterface $entityTypeManager,
    private readonly RouteMatchInterface $routeMatch,
  ) {}

  /**
   * Implements hook_page_attachments().
   */
  #[Hook('page_attachments')]
  public function pageAttachments(array &$attachments): void {
    $cache = CacheableMetadata::createFromRenderArray($attachments)->addCacheContexts(['route']);
    $data = NULL;

    if ($this->routeMatch->getRouteName() === 'entity.node.canonical') {
      $node = $this->routeMatch->getParameter('node');
      if ($node instanceof NodeInterface && $node->bundle() === 'songs') {
        $data = $this->song($node, $cache);
      }
    }
    elseif ($this->routeMatch->getRouteName() === 'entity.taxonomy_term.canonical') {
      $term = $this->routeMatch->getParameter('taxonomy_term');
      if ($term instanceof TermInterface && $term->bundle() === 'vessel') {
        $data = $this->album($term, $cache);
      }
    }

    if ($data) {
      $attachments['#attached']['html_head'][] = [
        [
          '#type' => 'html_tag',
          '#tag' => 'script',
          '#attributes' => ['type' => 'application/ld+json'],
          // Json::encode() escapes <, >, & and quotes inside values.
          '#value' => Markup::create(Json::encode(['@context' => 'https://schema.org'] + $data)),
        ],
        'nazilic_seo_structured_data',
      ];
    }
    $cache->applyTo($attachments);
  }

  /**
   * Describes a song.
   */
  private function song(NodeInterface $song, CacheableMetadata $cache): array {
    $cache->addCacheableDependency($song);
    $album = $this->reference($song, 'field_vessel', $cache);
    return array_filter([
      '@type' => 'MusicRecording',
      'name' => $song->label(),
      'url' => $this->url($song),
      'image' => $this->image($song, $cache),
      'byArtist' => $this->artist($song, $cache),
      'inAlbum' => $album ? [
        '@type' => 'MusicAlbum',
        'name' => $album->label(),
        'url' => $this->url($album),
      ] : NULL,
    ]);
  }

  /**
   * Describes an album and the songs on it.
   */
  private function album(TermInterface $album, CacheableMetadata $cache): array {
    $cache->addCacheableDependency($album)->addCacheTags(['node_list:songs']);
    $storage = $this->entityTypeManager->getStorage('node');
    $ids = $storage->getQuery()
      ->accessCheck(TRUE)
      ->condition('type', 'songs')
      ->condition('status', 1)
      ->condition('field_vessel', $album->id())
      ->sort('field_song_number')
      ->execute();

    $tracks = [];
    foreach ($storage->loadMultiple($ids) as $song) {
      $tracks[] = [
        '@type' => 'MusicRecording',
        'name' => $song->label(),
        'url' => $this->url($song),
      ];
    }

    $year = trim((string) $album->get('field_year_of_release')->value);
    $description = Html::decodeEntities(strip_tags((string) $album->getDescription()));
    return array_filter([
      '@type' => 'MusicAlbum',
      'name' => $album->label(),
      'url' => $this->url($album),
      'image' => $this->image($album, $cache),
      'description' => trim(preg_replace('/[\s\x{00A0}]+/u', ' ', $description)),
      'byArtist' => $this->artist($album, $cache),
      // Albums still to come have text such as "TBA" here.
      'datePublished' => preg_match('/^\d{4}$/', $year) ? $year : NULL,
      'numTracks' => count($tracks),
      'track' => $tracks,
    ]);
  }

  /**
   * Describes the artist, which is the collection the item belongs to.
   */
  private function artist(FieldableEntityInterface $entity, CacheableMetadata $cache): ?array {
    $collection = $this->reference($entity, 'field_collection', $cache);
    return $collection ? [
      '@type' => 'MusicGroup',
      'name' => $collection->label(),
      'url' => $this->url($collection),
    ] : NULL;
  }

  /**
   * Gets the address of the item's image, sized for sharing.
   */
  private function image(FieldableEntityInterface $entity, CacheableMetadata $cache): ?string {
    $media = $this->reference($entity, 'field_image', $cache);
    $file = $media ? $this->reference($media, 'field_media_image', $cache) : NULL;
    $style = $this->entityTypeManager->getStorage('image_style')->load('og_image');
    if (!$file || !$style) {
      return NULL;
    }
    $cache->addCacheableDependency($style);
    return $style->buildUrl($file->getFileUri());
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

  /**
   * Gets an entity's absolute URL.
   */
  private function url(FieldableEntityInterface $entity): string {
    return $entity->toUrl('canonical', ['absolute' => TRUE])->toString(TRUE)->getGeneratedUrl();
  }

}
