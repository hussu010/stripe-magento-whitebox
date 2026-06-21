<?php
use Magento\Framework\App\Bootstrap;
require '/var/www/html/app/bootstrap.php';
$bootstrap = Bootstrap::create(BP, $_SERVER);
$om = $bootstrap->getObjectManager();
$state = $om->get(\Magento\Framework\App\State::class);
try { $state->setAreaCode('adminhtml'); } catch (\Exception $e) {}
$repo = $om->get(\Magento\Catalog\Api\ProductRepositoryInterface::class);
$sku = 'VIRTUAL-POC';
try { $p = $repo->get($sku); echo "exists: ".$p->getId()."\n"; }
catch (\Exception $e) {
  $p = $om->create(\Magento\Catalog\Model\Product::class);
  $p->setSku($sku)->setName('Virtual POC Item')->setTypeId('virtual')
    ->setAttributeSetId(4)->setStatus(1)->setVisibility(4)->setPrice(100.00)
    ->setTaxClassId(2)->setWebsiteIds([1])
    ->setStockData(['use_config_manage_stock'=>1,'is_in_stock'=>1,'qty'=>1000]);
  $p = $repo->save($p);
  echo "created id ".$p->getId()." sku ".$p->getSku()." type ".$p->getTypeId()."\n";
}
