<?php
namespace MysqlShimProbe;

use Laminas\ServiceManager\ServiceLocatorInterface;
use Omeka\Module\AbstractModule;

// E2E fixture (tests/e2e/mysql-shim-candidate.spec.mjs): the DDL that modules write.
class Module extends AbstractModule
{
    public function install(ServiceLocatorInterface $services)
    {
        $connection = $services->get('Omeka\Connection');
        $connection->executeStatement(
            'CREATE TABLE `mysql_shim_probe` (
                `id` INT UNSIGNED AUTO_INCREMENT NOT NULL,
                `property_id` INT NOT NULL,
                `label` VARCHAR(190) COLLATE utf8mb4_unicode_ci NOT NULL,
                `price` DECIMAL(10, 2) NOT NULL,
                `ratio` DOUBLE NOT NULL,
                PRIMARY KEY (`id`),
                KEY `label` (`label`),
                CONSTRAINT `FK_mysql_shim_probe` FOREIGN KEY (`property_id`) REFERENCES `property` (`id`) ON DELETE CASCADE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
        $connection->executeStatement(
            'INSERT INTO `mysql_shim_probe` (`property_id`, `label`, `price`, `ratio`) VALUES (1, ?, 2.5, 2.5), (1, ?, 3.5, 3.5), (1, ?, 4.5, 4.5)',
            ['zebra', 'Álbum', 'beta']
        );
    }

    public function uninstall(ServiceLocatorInterface $services)
    {
        $services->get('Omeka\Connection')->executeStatement('DROP TABLE IF EXISTS `mysql_shim_probe`');
    }
}
