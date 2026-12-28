<?php

declare(strict_types=1);

namespace Drupal\nazilic_player;

use Drupal\Component\Serialization\Json;
use Drupal\Core\Database\Connection;
use Drupal\file\FileInterface;

/**
 * Stores the waveform outline of each audio file.
 *
 * Without a stored outline, every visitor's browser would have to download and
 * decode the whole song just to draw it.
 */
final class WaveformStorage {

  public function __construct(private readonly Connection $database) {}

  /**
   * Loads a waveform as ['duration' => float, 'peaks' => float[]].
   */
  public function load(FileInterface $file): ?array {
    $row = $this->database->select('nazilic_player_waveform', 'w')
      ->fields('w', ['duration', 'peaks'])
      ->condition('fid', $file->id())
      ->execute()
      ->fetchAssoc();
    return $row ? ['duration' => (float) $row['duration'], 'peaks' => Json::decode($row['peaks'])] : NULL;
  }

  /**
   * Saves a waveform.
   *
   * @param \Drupal\file\FileInterface $file
   *   The audio file.
   * @param float $duration
   *   The length in seconds.
   * @param float[] $peaks
   *   Values from 0 to 1.
   */
  public function save(FileInterface $file, float $duration, array $peaks): void {
    $this->database->merge('nazilic_player_waveform')
      ->key('fid', $file->id())
      ->fields(['duration' => $duration, 'peaks' => Json::encode($peaks)])
      ->execute();
  }

  /**
   * Forgets a deleted file.
   */
  public function delete(FileInterface $file): void {
    $this->database->delete('nazilic_player_waveform')->condition('fid', $file->id())->execute();
  }

}
