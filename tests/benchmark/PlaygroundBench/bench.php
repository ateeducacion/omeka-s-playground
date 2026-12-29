<?php
// Benchmark only (tests/benchmark/run.mjs). ?op=<name>&times=<n> runs one operation
// n times in one request, through Omeka's API or connection, and answers in JSON
// the milliseconds of each, what it found (to compare databases), and the memory.
error_reporting(E_ALL & ~E_DEPRECATED);
set_time_limit(0);
require '/www/omeka/bootstrap.php';

$services = Omeka\Mvc\Application::init(require OMEKA_PATH . '/application/config/application.config.php')->getServiceManager();
$api = $services->get('Omeka\ApiManager');
$db = $services->get('Omeka\Connection');
$em = $services->get('Omeka\EntityManager');
$logIn = fn () => $services->get('Omeka\AuthenticationService')->getStorage()
    ->write($em->getRepository(Omeka\Entity\User::class)->findOneBy(['role' => 'global_admin']));
$logIn();

$literal = fn ($property, $text, $lang = null) => ['property_id' => $property, 'type' => 'literal', '@value' => $text, '@language' => $lang];
$item = fn ($i) => [
    'dcterms:title' => [$literal(1, "Benchmark item $i: canción del niño", 'es')],
    'dcterms:description' => [$literal(4, 'Ελληνική γλώσσα, العربية and some more text about this item.')],
    'dcterms:creator' => [$literal(2, "Author $i")],
];
$create = fn ($i) => $api->create('items', $item($i))->getContent()->id();
$total = fn ($query) => $api->search('items', $query)->getTotalResults();
$ids = fn ($query) => array_map(fn ($found) => $found->id(), $api->search('items', $query + ['per_page' => 25, 'page' => 1])->getContent());
$last = fn () => (int) $db->fetchOne('SELECT MAX(id) FROM item');

$words = ['canción', 'educación', 'árbol', 'Málaga', 'año', 'niño', 'pingüino', 'José', 'γλώσσα', 'العربية', 'harbour', 'lighthouse', 'survey', 'mapa', 'historia'];
$seed = function (int $count) use ($db, $words) {
    $now = '2026-01-01 00:00:00';
    $next = (int) $db->fetchOne('SELECT MAX(id) FROM resource') + 1;
    $insert = function ($table, $columns, $rows) use ($db) {
        foreach (array_chunk($rows, 100) as $chunk) {
            $db->executeStatement(
                "INSERT INTO `$table` ($columns) VALUES " . implode(', ', array_fill(0, count($chunk), '(' . implode(', ', array_fill(0, count($chunk[0]), '?')) . ')')),
                array_merge(...$chunk)
            );
        }
    };
    $db->beginTransaction();
    foreach (array_chunk(range(0, $count - 1), 500) as $chunk) {
        $resources = $items = $values = $texts = [];
        foreach ($chunk as $i) {
            $id = $next + $i;
            $title = $words[$i % 15] . ' ' . $words[($i * 7 + 3) % 15] . " $i";
            $text = implode(' ', array_map(fn ($k) => $words[($i * $k + $k) % 15], range(1, 8)));
            $resources[] = [$id, 1, $title, 1, $now, $now, 'Omeka\Entity\Item'];
            $items[] = [$id];
            $values[] = [$id, 1, 'literal', 'es', $title, 1];
            $values[] = [$id, 4, 'literal', null, $text, 1];
            $values[] = [$id, 2, 'literal', null, 'Author ' . ($i % 50), 1];
            $texts[] = [$id, 'items', 1, 1, $title, "$title\n$text\nAuthor " . ($i % 50)];
        }
        $insert('resource', '`id`, `owner_id`, `title`, `is_public`, `created`, `modified`, `resource_type`', $resources);
        $insert('item', '`id`', $items);
        $insert('value', '`resource_id`, `property_id`, `type`, `lang`, `value`, `is_public`', $values);
        $insert('fulltext_search', '`id`, `resource`, `owner_id`, `is_public`, `title`, `text`', $texts);
    }
    $db->commit();
    return $count;
};

$operations = [
    'item create' => $create,
    'item update' => fn ($i) => $api->update('items', $last(), $item("$i changed"))->getContent()->displayTitle(),
    'item partial update' => fn ($i) => $api->update('items', $last(), ['o:is_public' => $i % 2], [], ['isPartial' => true])->getContent()->isPublic(),
    'item delete' => fn ($i) => (bool) $api->delete('items', $last()),
    'batch create 20' => fn ($i) => count($api->batchCreate('items', array_map($item, range(1, 20)))->getContent()),
    'batch update 20' => fn ($i) => count($api->batchUpdate('items', $db->fetchFirstColumn('SELECT id FROM item ORDER BY id DESC LIMIT 20'), ['o:is_public' => 1], ['isPartial' => true])->getContent()),
    'batch delete 20' => fn ($i) => count($api->batchDelete('items', $db->fetchFirstColumn('SELECT id FROM item ORDER BY id DESC LIMIT 20'))->getContent()),
    'media create' => fn ($i) => $api->create('media', ['o:ingester' => 'html', 'html' => "<p>$i</p>", 'o:item' => ['o:id' => $last()]] + $item($i))->getContent()->ingester(),
    'item set create' => fn ($i) => $api->create('item_sets', $item($i))->getContent()->displayTitle(),
    'template create' => fn ($i) => count($api->create('resource_templates', ['o:label' => "Bench $i " . uniqid(), 'o:resource_template_property' => array_map(fn ($p) => ['o:property' => ['o:id' => $p]], range(1, 10))])->getContent()->resourceTemplateProperties()),
    'vocabulary import' => fn ($i) => count($api->create('vocabularies', ['o:namespace_uri' => 'http://example.org/' . uniqid(), 'o:prefix' => 'b' . uniqid(), 'o:label' => 'Bench',
        'o:property' => array_map(fn ($p) => ['o:local_name' => "p$p", 'o:label' => "P $p"], range(1, 50))])->getContent()->properties()),
    'schema change' => function ($i) use ($db) {
        $db->executeStatement('CREATE TABLE bench_ddl (id INT AUTO_INCREMENT NOT NULL, item_id INT NOT NULL, label VARCHAR(190) NOT NULL, INDEX IDX_label (label), PRIMARY KEY(id)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE = InnoDB');
        $db->executeStatement('ALTER TABLE bench_ddl ADD CONSTRAINT FK_bench FOREIGN KEY (item_id) REFERENCES item (id) ON DELETE CASCADE');
        $db->executeStatement('ALTER TABLE bench_ddl ADD extra INT DEFAULT NULL');
        $db->executeStatement('DROP TABLE bench_ddl');
        return true;
    },
    'list by date' => fn () => $ids(['sort_by' => 'id', 'sort_order' => 'desc']),
    'list by title' => fn () => $ids(['sort_by' => 'title', 'sort_order' => 'asc']),
    'list by title, page 5' => fn () => $ids(['sort_by' => 'title', 'sort_order' => 'desc', 'page' => 5]),
    'full-text search' => fn () => $total(['fulltext_search' => 'harbour lighthouse']),
    'property contains' => fn () => $total(['property' => [['joiner' => 'and', 'property' => 1, 'type' => 'in', 'text' => 'harbour']]]),
    'three filters' => fn () => $total(['property' => [
        ['joiner' => 'and', 'property' => 1, 'type' => 'in', 'text' => 'survey'],
        ['joiner' => 'and', 'property' => 2, 'type' => 'eq', 'text' => 'Author 7'],
        ['joiner' => 'and', 'property' => 4, 'type' => 'ex'],
    ], 'sort_by' => 'dcterms:title']),
];
$operations['seed'] = fn () => $seed((int) $_GET['items']);

$op = $_GET['op'];
// The library counts the statements that SQLite ran directly and the translated ones.
$connection = $db->getWrappedConnection();
$stats = fn () => method_exists($connection, 'engine') ? $connection->engine()->stats() : [];
$before = $stats();
$times = [];
for ($i = 0; $i < (int) ($_GET['times'] ?? 1); $i++) {
    $start = hrtime(true);
    $answer = $operations[$op]($i);
    $times[] = round((hrtime(true) - $start) / 1e6, 3);
    // Each time like in a new request: nothing is loaded but the user.
    $em->clear();
    $logIn();
}
header('Content-Type: application/json');
echo json_encode([
    'ms' => $times,
    'answer' => $answer,
    'peak' => memory_get_peak_usage(true),
    'statements' => array_combine(array_keys($before), array_map(fn ($a, $b) => $a - $b, $stats(), $before)),
], JSON_UNESCAPED_UNICODE);
