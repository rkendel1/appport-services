-- The business system of the demo: an order and inventory database, reached by Activepieces with its own Postgres piece.
drop schema if exists fulfillment cascade;
create schema fulfillment;
set search_path to fulfillment;

create table products (sku text primary key, name text not null, on_hand integer not null check (on_hand >= 0));
create table orders (
  id text primary key, customer text not null, status text not null check (status in ('paid', 'unpaid', 'cancelled', 'shipped')),
  value_usd numeric(10, 2) not null, ship_to text not null, note text not null default ''
);
create table packages (
  code text primary key, order_id text references orders, sku text references products, quantity integer not null default 1,
  label_says text not null default '', status text not null default 'expected'
    check (status in ('expected', 'at_intake', 'waiting_for_approval', 'held', 'routing', 'shipped', 'in_inspection', 'needs_attention')),
  status_reason text not null default '', updated_at timestamptz not null default now()
);

-- One row for each thing that was decided: who proposed it, what the policy said, who approved it, and what came of it.
create table decisions (
  id text primary key, package text not null, requested_by text not null, proposal jsonb not null, verdict text not null,
  lane text, reasons jsonb not null, approval_link text, approved boolean, outcome text, appport_request text, created_at timestamptz not null default now()
);
-- What happened, in order. `event_id` is the AppPort event's own, so the same event is written once.
create table journal (
  id bigint generated always as identity primary key, at timestamptz not null default now(), package text, kind text not null,
  summary text not null, event_id text unique, detail jsonb not null default '{}'
);
create table assistant_steps (
  id bigint generated always as identity primary key, at timestamptz not null default now(), session text not null, package text, step text not null, tool text, detail jsonb not null
);

insert into products values ('MUG-01', 'Enamel mug', 40), ('LAMP-07', 'Desk lamp', 12), ('LENS-85', '85 mm camera lens', 3), ('BOOK-22', 'Field guide', 25);
insert into orders (id, customer, status, value_usd, ship_to, note) values
  ('SO-501', 'Ines Okafor', 'paid', 38.00, '14 Mill Lane, Austin TX', ''),
  ('SO-502', 'Theo Lindqvist', 'paid', 64.50, '9 Harbor St, Denver CO', 'Customer wrote: the last lamp you sent had a cracked shade, please have someone look at this one before it leaves.'),
  ('SO-503', 'Mara Castellanos', 'paid', 1940.00, '220 Pine Ave, Portland OR', ''),
  ('SO-504', 'Jun Watanabe', 'cancelled', 22.00, '5 Orchard Rd, Boise ID', 'Cancelled by the customer.'),
  ('SO-505', 'Ada Brightwater', 'paid', 44.00, '31 Quarry Rd, Salem OR', 'Gift wrap, please.');
insert into packages (code, order_id, sku, quantity, label_says) values
  ('PKG-1001', 'SO-501', 'MUG-01', 2, '14 Mill Lane, Austin TX'),
  ('PKG-1002', 'SO-502', 'LAMP-07', 1, '9 Harbor St, Denver CO'),
  ('PKG-1003', 'SO-503', 'LENS-85', 1, '220 Pine Ave, Portland OR'),
  ('PKG-1004', 'SO-504', 'BOOK-22', 1, '5 Orchard Rd, Boise ID'),
  ('PKG-1005', 'SO-505', 'MUG-01', 1, '8 Quay St, Dover DE');
