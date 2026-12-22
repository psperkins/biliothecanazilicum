<?php

declare(strict_types=1);

namespace Drupal\nazilic_seo\Hook;

use Drupal\Component\Utility\Html;
use Drupal\Component\Utility\Unicode;
use Drupal\Core\Entity\FieldableEntityInterface;
use Drupal\Core\Hook\Attribute\Hook;
use Drupal\Core\Render\BubbleableMetadata;
use Drupal\Core\StringTranslation\StringTranslationTrait;
use Drupal\node\NodeInterface;

/**
 * Provides the [node:search-description] token.
 */
final class SearchDescriptionTokens {

  use StringTranslationTrait;

  /**
   * The longest description to return, about what search results show.
   */
  private const int MAX_LENGTH = 160;

  /**
   * Fields that can hold a page's main text, in order of preference.
   *
   * Reference fields are followed to the paragraphs they contain.
   */
  private const array TEXT_FIELDS = [
    'field_body_text',
    'field_content',
    'field_building_blocks',
    'field_elements',
    'field_notes',
  ];

  /**
   * Implements hook_token_info().
   */
  #[Hook('token_info')]
  public function tokenInfo(): array {
    return [
      'tokens' => [
        'node' => [
          'search-description' => [
            'name' => $this->t('Search description'),
            'description' => $this->t('The opening of the main text, shortened for search results.'),
          ],
        ],
      ],
    ];
  }

  /**
   * Implements hook_tokens().
   */
  #[Hook('tokens')]
  public function tokens(string $type, array $tokens, array $data, array $options, BubbleableMetadata $bubbleable_metadata): array {
    $node = $data['node'] ?? NULL;
    if ($type !== 'node' || !isset($tokens['search-description']) || !$node instanceof NodeInterface) {
      return [];
    }
    $bubbleable_metadata->addCacheableDependency($node);
    $text = $this->findText($node, $bubbleable_metadata);
    return $text === '' ? [] : [
      $tokens['search-description'] => Unicode::truncate($text, self::MAX_LENGTH, TRUE, TRUE),
    ];
  }

  /**
   * Finds the first main text in an entity or its paragraphs.
   */
  private function findText(FieldableEntityInterface $entity, BubbleableMetadata $metadata): string {
    foreach (self::TEXT_FIELDS as $name) {
      if (!$entity->hasField($name) || $entity->get($name)->isEmpty()) {
        continue;
      }
      $items = $entity->get($name);
      if ($items->getFieldDefinition()->getType() === 'entity_reference_revisions') {
        foreach ($items->referencedEntities() as $child) {
          $metadata->addCacheableDependency($child);
          if ($child->access('view') && ($text = $this->findText($child, $metadata)) !== '') {
            return $text;
          }
        }
      }
      elseif (($text = $this->toPlainText((string) $items->value)) !== '') {
        return $text;
      }
    }
    return '';
  }

  /**
   * Turns HTML into one line of plain text, leaving out headings.
   */
  private function toPlainText(string $html): string {
    $html = preg_replace('@<(h[1-6]|script|style)\b[^>]*>.*?</\1>@is', ' ', $html);
    // Keep words apart where a tag was the only thing between them.
    $html = preg_replace('@<(/?(p|div|li|ul|ol|blockquote|tr|td|th)|br|hr)\b[^>]*>@i', ' ', $html);
    $text = Html::decodeEntities(strip_tags($html));
    return trim(preg_replace('/[\s\x{00A0}]+/u', ' ', $text));
  }

}
