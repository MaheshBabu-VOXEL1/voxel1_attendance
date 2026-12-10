-- My Home Grava Site Office (Kokapet / Narsingi): attendance radius is now 1.5 km (was 800 m, 0093).
-- Same change in both server checks: inside/outside (within_office) and the distance outside the
-- nearest office used for auto check-out (office_outside_by_m). Other sites unchanged.
create or replace function public.within_office(org uuid, lat double precision, lng double precision)
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    lat between -90 and 90
    and lng between -180 and 180
    and (
      public.distance_m(lat, lng, 17.3975051, 78.3157152) <= 1500
      or public.distance_m(lat, lng, 17.4484603, 78.3828482) <= 200
      or public.distance_m(lat, lng, 17.445888, 78.397484) <= 150
      or public.distance_m(lat, lng, 17.4629594, 78.3380491) <= 200
    ),
    false
  );
$$;

create or replace function public.office_outside_by_m(lat double precision, lng double precision)
returns double precision
language sql stable security definer set search_path = public as $$
  select least(
    public.distance_m(lat, lng, 17.3975051, 78.3157152) - 1500,
    public.distance_m(lat, lng, 17.4484603, 78.3828482) - 200,
    public.distance_m(lat, lng, 17.445888, 78.397484) - 150,
    public.distance_m(lat, lng, 17.4629594, 78.3380491) - 200
  );
$$;
revoke all on function public.office_outside_by_m(double precision, double precision) from public, anon, authenticated;
