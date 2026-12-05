-- A starting price book for a database that was never seeded (production). Plans, credit prices and operation prices came
-- only from the demo seed, so on the live site there were no plans: "Create a business" stopped at the plan step with
-- "That plan isn't available any more", and nothing could be priced. This adds version 1 only when the price book is empty,
-- with the same figures as the demo seed. The super admin changes them in Console → Plans (which publishes version 2).
-- A database that already has a price book (seeded, or set up by hand) is left exactly as it is.
do $$
begin
  if exists (select 1 from admin.price_book) or exists (select 1 from admin.plans) then
    return;
  end if;

  insert into admin.price_book(version, unit_price_cents, note, starts)
  values (1, 10, 'Starting prices', 'Launch');

  insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) values
    (1, 'research',        'Research run',          'One virtual-audience test',          120, 420, 0),
    (1, 'lookup',          'Contact lookup',        'Find one decision-maker',              2,   9, 1),
    (1, 'phone_lookup',    'Phone lookup',          'Find one direct or mobile number',    10,  63, 2),
    (1, 'verify',          'Email or phone check',  'Verify one contact',                   1,   3, 3),
    (1, 'minute',          'Call minute',           'Outbound calling',                     3,  12, 4),
    (1, 'sms',             'Text message',          'One text sent',                        2,   5, 5),
    (1, 'ai',              'AI summary or draft',   'Call summary, opener or reply',        1,   2, 6),
    (1, 'number',          'Phone number',          'One business number, each month',     20, 100, 7),
    (1, 'research_tokens', 'Research tokens',       'Simulation work, per 1,000 tokens',    1, 0.6, 8);

  insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, published_at, sort) values
    ('starter',    'Starter',      9900,  15,   1000, 1, now(), 0),
    ('growth',     'Growth',      49900,  75,   6000, 1, now(), 1),
    ('scale',      'Scale',      149000, 150,  20000, 1, now(), 2),
    ('enterprise', 'Enterprise', 400000, 250, 100000, 1, now(), 3);
end $$;
