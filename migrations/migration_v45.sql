BEGIN;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS deleted_profiles_are_inactive;
ALTER TABLE public.profiles ADD CONSTRAINT deleted_profiles_are_inactive
  CHECK (deleted_at IS NULL OR NOT is_active);

CREATE OR REPLACE FUNCTION public.set_user_zones(p_profile uuid, p_zones uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  target public.profiles%ROWTYPE;
BEGIN
  IF NOT coalesce(public.requester_is_active() AND public.my_role() = 'admin', false) THEN
    RAISE EXCEPTION 'Insufficient permissions to edit user zones';
  END IF;
  SELECT * INTO target FROM public.profiles WHERE id = p_profile AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'User not found'; END IF;

  IF target.role = 'customer' THEN
    p_zones := ARRAY[]::uuid[];
  END IF;
  IF EXISTS (
    SELECT 1 FROM unnest(p_zones) AS selected(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.project_zones AS zone WHERE zone.id = selected.id)
  ) THEN RAISE EXCEPTION 'Choose existing zones'; END IF;

  DELETE FROM public.zone_members
  WHERE profile_id = p_profile AND NOT (zone_id = ANY(coalesce(p_zones, ARRAY[]::uuid[])));
  INSERT INTO public.zone_members(zone_id, profile_id)
  SELECT id, p_profile FROM unnest(p_zones) AS selected(id)
  ON CONFLICT DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_ticketing_user(p_profile uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('bess-delete-ticketing-user'));
  IF NOT coalesce(public.requester_is_active() AND public.my_role() = 'admin', false) THEN
    RAISE EXCEPTION 'Insufficient permissions to delete users';
  END IF;
  IF p_profile IS NULL OR p_profile = auth.uid() THEN
    RAISE EXCEPTION 'You cannot delete your own account';
  END IF;

  UPDATE public.profiles SET is_active = false, deleted_at = now()
  WHERE id = p_profile AND deleted_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE auth.users SET banned_until = timestamptz '9999-12-31 00:00:00+00'
  WHERE id = p_profile;
  DELETE FROM auth.sessions WHERE user_id = p_profile;
  DELETE FROM public.zone_members WHERE profile_id = p_profile;
  DELETE FROM public.group_members WHERE member_type = 'profile' AND member_id = p_profile;
  DELETE FROM public.ltsa_profile_assignments WHERE profile_id = p_profile;
END;
$$;

REVOKE ALL ON FUNCTION public.set_user_zones(uuid,uuid[]),
  public.delete_ticketing_user(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_user_zones(uuid,uuid[]),
  public.delete_ticketing_user(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
