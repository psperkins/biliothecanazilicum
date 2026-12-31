<?php

declare(strict_types=1);

namespace Drupal\nazilic_player\Controller;

use Drupal\Component\Serialization\Json;
use Drupal\Core\Cache\CacheableMetadata;
use Drupal\Core\Cache\CacheTagsInvalidatorInterface;
use Drupal\Core\DependencyInjection\AutowireTrait;
use Drupal\Core\DependencyInjection\ContainerInjectionInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Flood\FloodInterface;
use Drupal\Core\Session\AccountInterface;
use Drupal\file\FileInterface;
use Drupal\nazilic_player\PlayCounter;
use Drupal\nazilic_player\SongInfo;
use Drupal\nazilic_player\WaveformStorage;
use Drupal\node\NodeInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpKernel\Exception\BadRequestHttpException;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

/**
 * Answers the player's requests for play counts and waveforms.
 */
final class PlayerController implements ContainerInjectionInterface {

  use AutowireTrait;

  /**
   * The most plays of one song counted from one address in an hour.
   */
  private const HOURLY_LIMIT = 10;

  /**
   * The most points a stored waveform can have.
   */
  private const MAX_PEAKS = 2000;

  /**
   * The most songs whose plays can be asked for at once.
   */
  private const MAX_SONGS = 100;

  public function __construct(
    private readonly PlayCounter $counter,
    private readonly WaveformStorage $waveforms,
    private readonly SongInfo $songInfo,
    private readonly FloodInterface $flood,
    private readonly AccountInterface $currentUser,
    private readonly CacheTagsInvalidatorInterface $cacheTagsInvalidator,
    private readonly EntityTypeManagerInterface $entityTypeManager,
  ) {}

  /**
   * Returns the song's total plays.
   */
  public function plays(NodeInterface $node): JsonResponse {
    $this->audioFile($node);
    return new JsonResponse(['plays' => $this->counter->total($node)]);
  }

  /**
   * Returns the total plays of several songs, by song ID.
   */
  public function totals(Request $request): JsonResponse {
    $ids = array_filter(explode(',', $request->query->getString('songs')), ctype_digit(...));
    if (!$ids || count($ids) > self::MAX_SONGS) {
      throw new BadRequestHttpException('Give between 1 and ' . self::MAX_SONGS . ' song IDs.');
    }
    $totals = [];
    foreach ($this->entityTypeManager->getStorage('node')->loadMultiple($ids) as $song) {
      if ($song->hasField('field_audio') && !$song->get('field_audio')->isEmpty() && $song->access('view')) {
        $totals[$song->id()] = $this->counter->total($song);
      }
    }
    return new JsonResponse(['plays' => (object) $totals]);
  }

  /**
   * Counts a play, unless it is ours or one of too many.
   */
  public function count(NodeInterface $node): JsonResponse {
    $this->audioFile($node);
    $event = 'nazilic_player.play.' . $node->id();
    $counted = $this->currentUser->isAnonymous() && $this->flood->isAllowed($event, self::HOURLY_LIMIT);
    if ($counted) {
      $this->flood->register($event);
      $this->counter->add($node);
    }
    return new JsonResponse([
      'plays' => $this->counter->total($node),
      'counted' => $counted,
      // For Google Analytics.
      'song' => [
        'title' => trim((string) $node->label()),
        'album' => $this->songInfo->reference($node, 'field_vessel', new CacheableMetadata())?->label(),
      ],
    ]);
  }

  /**
   * Saves the waveform an editor's browser worked out.
   */
  public function saveWaveform(NodeInterface $node, Request $request): JsonResponse {
    $file = $this->audioFile($node);
    $data = Json::decode($request->getContent());
    $peaks = $data['peaks'] ?? NULL;
    $duration = $data['duration'] ?? NULL;
    // The file may have been replaced since the editor opened the page.
    if (($data['file'] ?? NULL) !== (int) $file->id()
      || !is_numeric($duration) || $duration <= 0
      || !is_array($peaks) || !array_is_list($peaks) || !$peaks || count($peaks) > self::MAX_PEAKS
      || array_filter($peaks, static fn($peak): bool => !is_int($peak) && !is_float($peak))) {
      throw new BadRequestHttpException('Not a valid waveform for this song.');
    }
    $peaks = array_map(static fn($peak): float => round(max(0, min(1, $peak)), 3), $peaks);
    $this->waveforms->save($file, (float) $duration, $peaks);
    $this->cacheTagsInvalidator->invalidateTags($file->getCacheTags());
    return new JsonResponse(['saved' => TRUE]);
  }

  /**
   * Gets the song's audio file.
   */
  private function audioFile(NodeInterface $node): FileInterface {
    $media = $node->hasField('field_audio') ? $node->get('field_audio')->entity : NULL;
    $file = $media?->get('field_media_audio_file')->entity;
    if (!$file instanceof FileInterface || !$media->access('view')) {
      throw new NotFoundHttpException();
    }
    return $file;
  }

}
