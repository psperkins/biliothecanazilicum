<?php

declare(strict_types=1);

namespace Drupal\nazilic_player;

use Drupal\Core\Database\Connection;
use Drupal\node\NodeInterface;

/**
 * Counts song plays.
 *
 * Counts live in their own table so that a play never saves the song, which
 * would clear its cached page and change its "last updated" date.
 */
final class PlayCounter {

  public function __construct(private readonly Connection $database) {}

  /**
   * Adds one play.
   */
  public function add(NodeInterface $song): void {
    $this->database->merge('nazilic_player_plays')
      ->key('nid', $song->id())
      ->fields(['plays' => 1])
      ->expression('plays', '[plays] + 1')
      ->execute();
  }

  /**
   * Gets all plays: those counted here plus those brought from SoundCloud.
   */
  public function total(NodeInterface $song): int {
    $here = (int) $this->database->select('nazilic_player_plays', 'p')
      ->fields('p', ['plays'])
      ->condition('nid', $song->id())
      ->execute()
      ->fetchField();
    $imported = $song->hasField('field_soundcloud_plays') ? (int) $song->get('field_soundcloud_plays')->value : 0;
    return $here + $imported;
  }

  /**
   * Forgets a deleted song.
   */
  public function delete(NodeInterface $song): void {
    $this->database->delete('nazilic_player_plays')->condition('nid', $song->id())->execute();
  }

}
