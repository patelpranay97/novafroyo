-- Pints, added to the menu 2026-12-14. $15.00 + tax, 4 toppings included.
--
-- A pint is costed the same way as a cup: yogurt by the ounce, $0.50 per
-- included topping, plus packaging. Packaging is far heavier than a cup's
-- (~$0.015) because a pint leaves the shop:
--
--   4 x 1.5oz portion cup   $22.75 / 2500  = $0.0091 ea  = $0.0364
--   4 x 60mm portion lid    $26.50 / 2500  = $0.0106 ea  = $0.0424
--   1 x 16oz container     $104.50 / 1000  = $0.1045 ea  = $0.1045
--   1 x 96mm lid            $90.00 / 1000  = $0.0900 ea  = $0.0900
--   1 x shorty paper bag    $41.00 /  500  = $0.0820 ea  = $0.0820
--                                                   total  $0.3553
--
--   yogurt   16oz x $0.11   = $1.760
--   toppings  4   x $0.50   = $2.000
--   packaging               = $0.355
--                     total   $4.115
--
-- Both figures below are editable in the portal's Cost settings.

alter table public.daily_sales
  add column if not exists pints integer not null default 0 check (pints >= 0);

alter table public.settings
  add column if not exists pint_cost numeric(6,3) not null default 4.115,
  add column if not exists pint_oz numeric(5,2) not null default 16;
