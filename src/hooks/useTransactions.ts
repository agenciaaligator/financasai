import { useState, useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';
import { useToast } from '@/hooks/use-toast';
import { useOrganizationPermissions } from './useOrganizationPermissions';
import { useTranslation } from 'react-i18next';
import { formatCurrency } from '@/lib/formatCurrency';

export interface Transaction {
  id: string;
  title: string;
  amount: number;
  type: 'income' | 'expense';
  description?: string;
  date: string;
  category_id?: string;
  source: 'manual' | 'whatsapp';
  created_at: string;
  user_id: string;
  organization_id?: string;
  categories?: {
    name: string;
    color: string;
  };
  profiles?: {
    full_name: string | null;
    email: string | null;
  };
}

export interface Category {
  id: string;
  name: string;
  type: 'income' | 'expense';
  color: string;
}

export function useTransactions() {
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [loading, setLoading] = useState(true);
  const { user } = useAuth();
  const { toast } = useToast();
  const { organization_id, canViewOthers, loading: permsLoading } = useOrganizationPermissions();
  const { t } = useTranslation();

  const fetchTransactions = async (opts?: { silent?: boolean }) => {
    if (!user) return;

    // Em refetch "silent" (volta de foco, evento force-refetch), nao ativa o
    // loading pra nao esconder os dados ja renderizados — o dashboard mostra
    // spinner fullscreen enquanto loading === true e isso fazia parecer que
    // a tela recarregava do zero sempre que o usuario voltava a aba.
    if (!opts?.silent) {
      setLoading(true);
    }

    try {
      {
        // Consulta base com categorias (profiles serão buscados separadamente por causa do RLS)
        const baseSelect = `
            *,
            categories (
              name,
              color
            )
          `;

        // Sempre buscar minhas transações
        const myQuery = supabase
          .from('transactions')
          .select(baseSelect)
          .eq('user_id', user.id);

        // Se houver organização ativa, buscar também as da organização
        const orgQuery = organization_id
          ? supabase
              .from('transactions')
              .select(baseSelect)
              .eq('organization_id', organization_id)
          : null;

        // Executar em paralelo
        const [{ data: myData, error: myError }, orgResult] = await Promise.all([
          myQuery,
          orgQuery ? orgQuery : Promise.resolve({ data: [], error: null } as any)
        ]);

        const orgData = (orgResult as any)?.data || [];
        const orgError = (orgResult as any)?.error;

        if (myError || orgError) {
          const error = myError || orgError;
          throw error;
        }

        // Merge + dedupe
        const merged = [...(myData || []), ...(orgData || [])];
        const dedupedMap = new Map<string, any>();
        merged.forEach((t: any) => {
          dedupedMap.set(t.id, t);
        });
        const mergedDeduped = Array.from(dedupedMap.values());

        // Ordenar por date desc (mantém comportamento atual)
        mergedDeduped.sort((a: any, b: any) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

        // BUSCAR PROFILES SEPARADAMENTE (respeitando RLS)
        const userIds = [...new Set((mergedDeduped || []).map((t: any) => t.user_id))];
        let profilesMap: Record<string, { full_name: string | null; email: string | null }> = {};

        if (userIds.length > 0) {
          const { data: profilesData } = await supabase
            .from('profiles')
            .select('user_id, full_name, email')
            .in('user_id', userIds);

          if (profilesData) {
            profilesData.forEach((p: any) => {
              profilesMap[p.user_id] = {
                full_name: p.full_name,
                email: p.email
              };
            });
          }
        }

        // MERGE PROFILES COM TRANSAÇÕES
        const transactionsWithProfiles = (mergedDeduped || []).map((t: any) => ({
          ...t,
          profiles: profilesMap[t.user_id] || null
        }));

        setTransactions(transactionsWithProfiles);
      }
    } catch (error: any) {
      console.error('Erro ao carregar transações:', error);
      toast({
        title: t('toasts.connectionError', 'Erro de conexão'),
        description: t('toasts.loadTransactionsError', 'Não foi possível carregar transações. Verifique sua internet.'),
        variant: "destructive"
      });
    } finally {
      setLoading(false);
    }
  };

  const fetchCategories = async () => {
    if (!user) return;

    const { data, error } = await supabase
      .from('categories')
      .select('*')
      .order('name');

    if (error) {
      toast({
        title: t('toasts.loadCategoriesError', 'Erro ao carregar categorias'),
        description: error.message,
        variant: "destructive"
      });
      return;
    }

    // Dedup por (type, name): o seed rodou 2x no histórico, então vêm linhas
    // repetidas. Preferir a que tem organization_id sobre a global, senão a mais antiga.
    const rows = (data as Category[]) || [];
    const byKey = new Map<string, Category>();
    for (const row of rows) {
      const key = `${row.type}::${row.name.trim().toLowerCase()}`;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, row);
        continue;
      }
      const prevHasOrg = Boolean((prev as any).organization_id);
      const rowHasOrg = Boolean((row as any).organization_id);
      if (rowHasOrg && !prevHasOrg) byKey.set(key, row);
    }
    setCategories(Array.from(byKey.values()));
  };

  const addTransaction = async (transaction: Omit<Transaction, 'id' | 'created_at' | 'categories' | 'user_id' | 'organization_id' | 'profiles'>) => {
    if (!user) return;

    // Inserir transação SEM profiles
    const { data, error } = await supabase
      .from('transactions')
      .insert([{
        ...transaction,
        user_id: user.id,
        organization_id: organization_id || null
      }])
      .select(`
        *,
        categories (
          name,
          color
        )
      `)
      .single();

    if (error) {
      toast({
        title: t('toasts.addTransactionError', 'Erro ao adicionar transação'),
        description: error.message,
        variant: "destructive"
      });
      return { error };
    }

    // BUSCAR PROFILE SEPARADAMENTE
    const { data: profileData } = await supabase
      .from('profiles')
      .select('full_name, email')
      .eq('user_id', user.id)
      .single();

    const mappedData = {
      ...data,
      profiles: profileData || null
    } as Transaction;
    
    setTransactions(prev => [mappedData, ...prev]);
    toast({
      title: t('toasts.transactionAdded', 'Transação adicionada!'),
      description: t('toasts.transactionAddedDesc', '{{type}} de {{amount}} adicionada.', { type: transaction.type === 'income' ? t('transactions.income', 'Receita') : t('transactions.expense', 'Despesa'), amount: formatCurrency(transaction.amount) }),
    });

    // Check goal alerts after adding expense
    if (transaction.type === 'expense') {
      supabase.functions.invoke('check-goal-alerts', {
        body: { user_id: user.id }
      }).catch(err => console.warn('Goal alert check failed:', err));
    }

    return { error: null };
  };

  const deleteTransaction = async (id: string) => {
    const { error } = await supabase
      .from('transactions')
      .delete()
      .eq('id', id);

    if (error) {
      toast({
        title: t('toasts.deleteTransactionError', 'Erro ao excluir transação'),
        description: error.message,
        variant: "destructive"
      });
      return;
    }

    setTransactions(prev => prev.filter(t => t.id !== id));
    toast({
      title: t('toasts.transactionDeleted', 'Transação excluída'),
      description: t('toasts.transactionDeletedDesc', 'A transação foi removida com sucesso.'),
    });
  };

  useEffect(() => {
    if (!user) {
      setTransactions([]);
      setCategories([]);
      setLoading(false);
      return;
    }

    if (permsLoading) {
      return;
    }

    fetchTransactions();
    fetchCategories();

    // Refetch on focus — silent pra nao esconder a tela com spinner
    const handleFocus = () => {
      if (!document.hidden) {
        fetchTransactions({ silent: true });
      }
    };

    const handleForceRefetch = () => {
      fetchTransactions({ silent: true });
      fetchCategories();
    };

    window.addEventListener('visibilitychange', handleFocus);
    window.addEventListener('force-transactions-refetch', handleForceRefetch as unknown as EventListener);

    return () => {
      window.removeEventListener('visibilitychange', handleFocus);
      window.removeEventListener('force-transactions-refetch', handleForceRefetch as unknown as EventListener);
    };
  }, [user, organization_id, canViewOthers, permsLoading]);

  const balance = transactions.reduce((acc, transaction) => {
    return transaction.type === 'income' 
      ? acc + transaction.amount 
      : acc - transaction.amount;
  }, 0);

  const totalIncome = transactions
    .filter(t => t.type === 'income')
    .reduce((acc, t) => acc + t.amount, 0);

  const totalExpenses = transactions
    .filter(t => t.type === 'expense')
    .reduce((acc, t) => acc + t.amount, 0);

  const refetch = async () => {
    await fetchTransactions();
    await fetchCategories();
  };

  return {
    transactions,
    categories,
    loading,
    balance,
    totalIncome,
    totalExpenses,
    addTransaction,
    deleteTransaction,
    refetch
  };
}