<?php

declare(strict_types=1);

namespace Drupal\nazilic_player\Plugin\views\style;

use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\Core\Url;
use Drupal\nazilic_player\SongInfo;
use Drupal\nazilic_player\WaveformStorage;
use Drupal\node\NodeInterface;
use Drupal\views\Attribute\ViewsStyle;
use Drupal\views\Plugin\views\style\StylePluginBase;
use Symfony\Component\DependencyInjection\ContainerInterface;

/**
 * Plays a view's songs, in the view's order, in one waveform player.
 *
 * When none of the songs has audio, the rows are shown as a plain list.
 */
#[ViewsStyle(
  id: 'nazilic_playlist',
  title: new TranslatableMarkup('Song playlist'),
  help: new TranslatableMarkup('Plays the songs in a waveform player. Shows the rows as a list if no song has audio.'),
  theme: 'views_view_unformatted',
  display_types: ['normal'],
)]
final class SongPlaylist extends StylePluginBase {

  /**
   * The most points in each waveform.
   *
   * The player is too narrow to draw more, and every song's waveform is part of
   * the page.
   */
  private const PEAKS = 450;

  /**
   * {@inheritdoc}
   */
  protected $usesRowPlugin = TRUE;

  /**
   * {@inheritdoc}
   */
  protected $usesRowClass = TRUE;

  /**
   * {@inheritdoc}
   */
  protected $usesGrouping = FALSE;

  /**
   * The song information service.
   */
  private SongInfo $songInfo;

  /**
   * The waveform storage.
   */
  private WaveformStorage $waveforms;

  /**
   * {@inheritdoc}
   */
  public static function create(ContainerInterface $container, array $configuration, $plugin_id, $plugin_definition) {
    $instance = parent::create($container, $configuration, $plugin_id, $plugin_definition);
    $instance->songInfo = $container->get(SongInfo::class);
    $instance->waveforms = $container->get(WaveformStorage::class);
    return $instance;
  }

  /**
   * {@inheritdoc}
   */
  public function render() {
    $cache = new CacheableMetadata();
    $songs = array_filter(
      array_map(static fn($row) => $row->_entity, $this->view->result),
      static fn($entity): bool => $entity instanceof NodeInterface,
    );

    $tracks = [];
    $playable = [];
    $first = NULL;
    foreach ($songs as $song) {
      $cache->addCacheableDependency($song);
      $track = [
        'number' => $song->hasField('field_song_number') ? $song->get('field_song_number')->value : NULL,
        'title' => trim((string) $song->label()),
        'url' => $song->toUrl()->toString(),
        'duration' => NULL,
        'index' => NULL,
      ];
      if ($file = $this->songInfo->audioFile($song, $cache)) {
        $first ??= $file;
        $waveform = $this->waveforms->load($file);
        $track['index'] = count($playable);
        $track['duration'] = $waveform ? $this->clock($waveform['duration']) : NULL;
        $playable[] = [
          'id' => (int) $song->id(),
          'title' => $track['title'],
          'url' => $file->createFileUrl(),
          'playsUrl' => Url::fromRoute('nazilic_player.plays', ['node' => $song->id()])->toString(),
          'duration' => $waveform['duration'] ?? NULL,
          'peaks' => $waveform ? $this->reduce($waveform['peaks']) : NULL,
        ];
      }
      $tracks[] = $track;
    }

    if (!$playable) {
      $build = ['rows' => parent::render()];
      $cache->applyTo($build);
      return $build;
    }

    $album = $this->album($songs, $cache);
    $ids = implode(',', array_column($playable, 'id'));
    $build = [
      '#theme' => 'nazilic_playlist',
      '#title' => $playable[0]['title'],
      '#album' => $album ? $this->songInfo->albumName(reset($songs), $cache) : NULL,
      '#audio_url' => $playable[0]['url'],
      '#mime_type' => $first->getMimeType(),
      '#background_url' => $album ? $this->songInfo->background($album, $cache) : NULL,
      '#links' => $album ? $this->songInfo->links($album, 'field_product', $cache) : [],
      '#tracks' => $tracks,
      '#settings' => [
        'playsUrl' => Url::fromRoute('nazilic_player.totals', [], ['query' => ['songs' => $ids]])->toString(),
        'tracks' => $playable,
      ],
      '#attached' => ['library' => ['nazilic_player/playlist']],
    ];
    $cache->applyTo($build);
    return $build;
  }

  /**
   * Gets the album, if all the songs are on the same one.
   *
   * @param \Drupal\node\NodeInterface[] $songs
   *   The songs.
   * @param \Drupal\Core\Cache\CacheableMetadata $cache
   *   The cache metadata to add to.
   */
  private function album(array $songs, CacheableMetadata $cache) {
    $ids = array_map(static fn(NodeInterface $song) => $song->hasField('field_vessel') ? $song->get('field_vessel')->target_id : NULL, $songs);
    return count(array_unique($ids)) === 1 ? $this->songInfo->reference(reset($songs), 'field_vessel', $cache) : NULL;
  }

  /**
   * Shortens a waveform by averaging each slice.
   *
   * Keeping each slice's loudest point instead would even out the waveform.
   */
  private function reduce(array $peaks): array {
    $size = (int) ceil(count($peaks) / self::PEAKS);
    return $size > 1
      ? array_map(static fn(array $slice): float => round(array_sum($slice) / count($slice), 3), array_chunk($peaks, $size))
      : $peaks;
  }

  /**
   * Writes seconds as minutes and seconds.
   */
  private function clock(float $seconds): string {
    return sprintf('%d:%02d', intdiv((int) $seconds, 60), (int) $seconds % 60);
  }

}
