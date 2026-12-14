alter table public.postcards
  add column extra_image_paths text[] not null default '{}',
  add column extra_published_image_paths text[] not null default '{}',
  drop constraint postcards_description_check,
  add constraint postcards_description_check check (char_length(description) between 1 and 300),
  add constraint postcards_photo_count_check check (
    cardinality(extra_image_paths) <= 2
    and cardinality(extra_published_image_paths) <= 2
    and array_position(extra_image_paths, null) is null
    and array_position(extra_published_image_paths, null) is null
    and (
      (status = 'approved' and cardinality(extra_published_image_paths) = cardinality(extra_image_paths))
      or (status <> 'approved' and cardinality(extra_published_image_paths) = 0)
    )
  );

grant select (extra_published_image_paths) on public.postcards to anon, authenticated;
grant select (extra_image_paths) on public.postcards to authenticated;
