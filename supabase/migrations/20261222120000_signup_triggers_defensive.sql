-- Fix "Database error saving new user" no signup.
-- Blinda as 3 trigger functions que rodam em cadeia durante o signup
-- (auth.users AFTER INSERT -> profiles AFTER INSERT) pra que um erro em
-- qualquer passo subordinado seja capturado e logado em security_events
-- em vez de propagar e abortar a criação do usuário.

CREATE OR REPLACE FUNCTION public.handle_new_user_simple()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  org_id uuid;
  user_name text;
  user_phone text;
  user_password_set boolean;
BEGIN
  user_name := COALESCE(new.raw_user_meta_data ->> 'full_name', split_part(new.email, '@', 1));
  user_phone := new.raw_user_meta_data ->> 'phone_number';
  user_password_set := COALESCE((new.raw_user_meta_data ->> 'password_set')::boolean, false);

  BEGIN
    INSERT INTO public.profiles (user_id, full_name, email, phone_number, password_set)
    VALUES (new.id, user_name, new.email, user_phone, user_password_set)
    ON CONFLICT (user_id) DO UPDATE SET
      full_name = COALESCE(EXCLUDED.full_name, public.profiles.full_name),
      email = EXCLUDED.email,
      phone_number = COALESCE(EXCLUDED.phone_number, public.profiles.phone_number),
      password_set = GREATEST(public.profiles.password_set, EXCLUDED.password_set);
  EXCEPTION
    WHEN unique_violation THEN
      BEGIN
        INSERT INTO public.profiles (user_id, full_name, email, phone_number, password_set)
        VALUES (new.id, user_name, new.email, NULL, user_password_set)
        ON CONFLICT (user_id) DO UPDATE SET
          full_name = COALESCE(EXCLUDED.full_name, public.profiles.full_name),
          email = EXCLUDED.email,
          password_set = GREATEST(public.profiles.password_set, EXCLUDED.password_set);
        INSERT INTO public.security_events (event_type, phone_number, details)
        VALUES ('signup_phone_duplicate_dropped', user_phone,
                jsonb_build_object('user_id', new.id, 'email', new.email));
      EXCEPTION WHEN OTHERS THEN
        INSERT INTO public.security_events (event_type, details)
        VALUES ('signup_profile_insert_retry_failed',
                jsonb_build_object('user_id', new.id, 'error', SQLERRM));
      END;
    WHEN OTHERS THEN
      INSERT INTO public.security_events (event_type, details)
      VALUES ('signup_profile_insert_failed',
              jsonb_build_object('user_id', new.id, 'error', SQLERRM));
  END;

  BEGIN
    INSERT INTO public.organizations (owner_id, name)
    VALUES (new.id, user_name || ' - Organização')
    RETURNING id INTO org_id;

    INSERT INTO public.organization_members (organization_id, user_id, role, permissions)
    VALUES (org_id, new.id, 'owner',
            '{"view": true, "create": true, "edit": true, "delete": true}'::jsonb);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.security_events (event_type, details)
    VALUES ('signup_org_create_failed',
            jsonb_build_object('user_id', new.id, 'error', SQLERRM));
  END;

  RETURN new;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_new_user_role()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  BEGIN
    INSERT INTO public.user_roles (user_id, role)
    VALUES (NEW.user_id, 'free')
    ON CONFLICT (user_id, role) DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.security_events (event_type, details)
    VALUES ('signup_role_insert_failed',
            jsonb_build_object('user_id', NEW.user_id, 'error', SQLERRM));
  END;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_default_categories()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  BEGIN
    INSERT INTO public.categories (user_id, name, type, color) VALUES
      (NEW.user_id, 'Mercado', 'expense', '#22C55E'),
      (NEW.user_id, 'Restaurantes e delivery', 'expense', '#EF4444'),
      (NEW.user_id, 'Moradia', 'expense', '#8B5CF6'),
      (NEW.user_id, 'Contas da casa', 'expense', '#EAB308'),
      (NEW.user_id, 'Transporte', 'expense', '#F59E0B'),
      (NEW.user_id, 'Combustível', 'expense', '#FB923C'),
      (NEW.user_id, 'Saúde', 'expense', '#10B981'),
      (NEW.user_id, 'Educação', 'expense', '#3B82F6'),
      (NEW.user_id, 'Lazer', 'expense', '#EC4899'),
      (NEW.user_id, 'Assinaturas', 'expense', '#6366F1'),
      (NEW.user_id, 'Compras', 'expense', '#F97316'),
      (NEW.user_id, 'Cuidados pessoais', 'expense', '#D946EF'),
      (NEW.user_id, 'Pets', 'expense', '#A16207'),
      (NEW.user_id, 'Outros', 'expense', '#6B7280'),
      (NEW.user_id, 'Salário', 'income', '#059669'),
      (NEW.user_id, 'Serviços e freelance', 'income', '#0D9488'),
      (NEW.user_id, 'Vendas', 'income', '#0891B2'),
      (NEW.user_id, 'Investimentos', 'income', '#2563EB'),
      (NEW.user_id, 'Outros', 'income', '#16A34A')
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.security_events (event_type, details)
    VALUES ('signup_default_categories_failed',
            jsonb_build_object('user_id', NEW.user_id, 'error', SQLERRM));
  END;
  RETURN NEW;
END;
$function$;
