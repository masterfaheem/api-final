-- Client feedback 22 Nov 2026: trade-in bonus Rs 2,000 and original
-- charger +Rs 1,000 (was 3,000 / 1,500). Code defaults changed too;
-- this updates a stored 'valuation' setting if the team ever saved one,
-- and records the change in the settings history.
INSERT INTO tx_settings_history (company_id, skey, old_value, new_value, changed_by)
SELECT company_id, skey, value,
       JSON_SET(value, '$.tradeInBonus', 2000, '$.accessories.charger', 1000), NULL
  FROM tx_settings
 WHERE skey = 'valuation' AND JSON_VALID(value)
   AND (JSON_EXTRACT(value, '$.tradeInBonus') IS NOT NULL OR JSON_EXTRACT(value, '$.accessories.charger') IS NOT NULL);
UPDATE tx_settings
   SET value = JSON_SET(value, '$.tradeInBonus', 2000)
 WHERE skey = 'valuation' AND JSON_VALID(value) AND JSON_EXTRACT(value, '$.tradeInBonus') IS NOT NULL;
UPDATE tx_settings
   SET value = JSON_SET(value, '$.accessories.charger', 1000)
 WHERE skey = 'valuation' AND JSON_VALID(value) AND JSON_EXTRACT(value, '$.accessories.charger') IS NOT NULL;
