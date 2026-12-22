-- Expande as categorias default criadas no signup pra cobrir os termos
-- comuns que o AICategorizer ja reconhece (Mercado, Combustivel, Contas
-- da casa, Assinaturas, Lazer, Compras, Cuidados pessoais, Pets,
-- Restaurantes e delivery). Reduz a frequencia com que o user cai em
-- "Outros" ou precisa criar categoria no primeiro uso.

CREATE OR REPLACE FUNCTION public.create_default_categories()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  -- Despesas (16) — ordem reflete uso tipico no dia-a-dia
  INSERT INTO public.categories (user_id, name, type, color) VALUES
    (NEW.user_id, 'Mercado',                  'expense', '#EF4444'),
    (NEW.user_id, 'Restaurantes e delivery',  'expense', '#F43F5E'),
    (NEW.user_id, 'Alimentação',              'expense', '#DC2626'),
    (NEW.user_id, 'Transporte',               'expense', '#F59E0B'),
    (NEW.user_id, 'Combustível',              'expense', '#D97706'),
    (NEW.user_id, 'Moradia',                  'expense', '#8B5CF6'),
    (NEW.user_id, 'Contas da casa',           'expense', '#7C3AED'),
    (NEW.user_id, 'Saúde',                    'expense', '#10B981'),
    (NEW.user_id, 'Educação',                 'expense', '#3B82F6'),
    (NEW.user_id, 'Lazer',                    'expense', '#EC4899'),
    (NEW.user_id, 'Assinaturas',              'expense', '#A855F7'),
    (NEW.user_id, 'Compras',                  'expense', '#F97316'),
    (NEW.user_id, 'Vestuário',                'expense', '#FB923C'),
    (NEW.user_id, 'Cuidados pessoais',        'expense', '#06B6D4'),
    (NEW.user_id, 'Pets',                     'expense', '#14B8A6'),
    (NEW.user_id, 'Outros',                   'expense', '#6B7280')
  ON CONFLICT DO NOTHING;

  -- Receitas (5)
  INSERT INTO public.categories (user_id, name, type, color) VALUES
    (NEW.user_id, 'Salário',        'income', '#059669'),
    (NEW.user_id, 'Freelance',      'income', '#0D9488'),
    (NEW.user_id, 'Investimentos',  'income', '#0891B2'),
    (NEW.user_id, 'Vendas',         'income', '#16A34A'),
    (NEW.user_id, 'Outros',         'income', '#22C55E')
  ON CONFLICT DO NOTHING;

  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Nao bloquear signup se insert falhar (constraint unique, etc).
  -- O trigger defensivo em 20261222120000_signup_triggers_defensive.sql
  -- ja cobre isso, mas re-aplicamos aqui pra manter paridade.
  RAISE WARNING 'create_default_categories: %', SQLERRM;
  RETURN NEW;
END;
$$;

-- Backfill: adiciona categorias faltantes pros usuarios existentes que
-- ja estao cadastrados, sem duplicar as que ja tem. Usamos uma CTE pra
-- gerar as linhas e INSERT com NOT EXISTS pra idempotencia.
WITH defaults AS (
  SELECT * FROM (VALUES
    ('Mercado',                  'expense', '#EF4444'),
    ('Restaurantes e delivery',  'expense', '#F43F5E'),
    ('Alimentação',              'expense', '#DC2626'),
    ('Transporte',               'expense', '#F59E0B'),
    ('Combustível',              'expense', '#D97706'),
    ('Moradia',                  'expense', '#8B5CF6'),
    ('Contas da casa',           'expense', '#7C3AED'),
    ('Saúde',                    'expense', '#10B981'),
    ('Educação',                 'expense', '#3B82F6'),
    ('Lazer',                    'expense', '#EC4899'),
    ('Assinaturas',              'expense', '#A855F7'),
    ('Compras',                  'expense', '#F97316'),
    ('Vestuário',                'expense', '#FB923C'),
    ('Cuidados pessoais',        'expense', '#06B6D4'),
    ('Pets',                     'expense', '#14B8A6'),
    ('Outros',                   'expense', '#6B7280'),
    ('Salário',                  'income',  '#059669'),
    ('Freelance',                'income',  '#0D9488'),
    ('Investimentos',            'income',  '#0891B2'),
    ('Vendas',                   'income',  '#16A34A'),
    ('Outros',                   'income',  '#22C55E')
  ) AS t(name, type, color)
)
INSERT INTO public.categories (user_id, name, type, color)
SELECT p.user_id, d.name, d.type::text, d.color
FROM public.profiles p
CROSS JOIN defaults d
WHERE NOT EXISTS (
  SELECT 1
  FROM public.categories c
  WHERE c.user_id = p.user_id
    AND c.type = d.type::text
    AND lower(c.name) = lower(d.name)
);
