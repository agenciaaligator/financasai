import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import './i18n'
import { initAnalytics } from './lib/analytics'

console.log('[MAIN] App inicializando...');

// Inicializa analytics o quanto antes (silenciosamente no-op se as chaves nao
// estiverem configuradas no .env)
initAnalytics();

// Função AGRESSIVA para buscar versão remota - tenta version.txt primeiro
async function fetchRemoteVersion(timeoutMs = 1500): Promise<string | null> {
  // Desabilitar em desenvolvimento para evitar loop infinito
  if (import.meta.env.DEV) {
    console.log('[VERSION] Modo dev - skip verificação remota');
    return null;
  }
  
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    // Tentar version.txt primeiro (texto puro, menos cache)
    const resTxt = await fetch('/version.txt?cb=' + Date.now(), {
      cache: 'no-store',
      headers: { 
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache'
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    
    if (resTxt.ok) {
      const txt = await resTxt.text();
      const version = txt.trim().replace('v-', '');
      console.log('[VERSION] Versão remota (txt):', version);
      return version;
    }
  } catch (e) {
    console.warn('[VERSION] Erro ao buscar version.txt, tentando version.json:', e);
  }
  
  // Fallback: tentar version.json
  clearTimeout(timer);
  const timer2 = setTimeout(() => controller.abort(), timeoutMs);
  
  try {
    const resJson = await fetch('/version.json?cb=' + Date.now(), {
      cache: 'no-store',
      headers: { 
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache'
      },
      signal: controller.signal,
    });
    clearTimeout(timer2);
    
    if (!resJson.ok) {
      console.warn('[VERSION] HTTP', resJson.status);
      return null;
    }
    
    const json = await resJson.json();
    console.log('[VERSION] Versão remota (json):', json.version);
    return String(json.version || '');
  } catch (e) {
    clearTimeout(timer2);
    console.warn('[VERSION] Erro ao buscar version.json:', e);
    return null;
  }
}

// Função para limpar tudo e recarregar
async function clearAllAndReload(newVersion: string) {
  console.log('[VERSION] Limpando caches e recarregando para versão:', newVersion);
  
  // Preservar flags de recovery ANTES de limpar
  const recoveryFlag = sessionStorage.getItem('supabase_recovery');
  const recoveryHash = sessionStorage.getItem('supabase_recovery_hash');
  const recoveryPath = sessionStorage.getItem('supabase_recovery_path');

  // Preservar tokens de autenticacao do Supabase: sem isso, qualquer Ctrl+F5
  // apos um deploy nos deslogava o usuario, porque o version check diverge
  // depois de cada build novo.
  const authTokens: Record<string, string> = {};
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith('sb-')) {
      const v = localStorage.getItem(k);
      if (v !== null) authTokens[k] = v;
    }
  }

  try {
    // Limpar storage
    localStorage.clear();
    sessionStorage.clear();

    // Restaurar flags de recovery se existiam
    if (recoveryFlag) {
      sessionStorage.setItem('supabase_recovery', recoveryFlag);
      sessionStorage.setItem('supabase_recovery_hash', recoveryHash || '');
      sessionStorage.setItem('supabase_recovery_path', recoveryPath || '/reset-password');
    }

    // Restaurar tokens de auth
    for (const [k, v] of Object.entries(authTokens)) localStorage.setItem(k, v);
    
    // Limpar Cache API
    if ('caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map(n => caches.delete(n)));
    }
    
    // Unregister Service Workers
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map(r => r.unregister()));
    }
    
    // Salvar nova versão
    localStorage.setItem('app_version', newVersion);
  } catch (e) {
    console.error('[VERSION] Erro ao limpar caches:', e);
  } finally {
    // Redirecionar para o path original (não sempre /)
    // CRÍTICO: preservar o hash (contém access_token de recovery do Supabase)
    const targetPath = recoveryPath || window.location.pathname || '/';
    const hashToPreserve = recoveryHash || window.location.hash || '';
    // Preserva query params existentes (ex: ?tab=transactions) tirando o
    // ?v= antigo pra nao duplicar e tambem ?logout=/?force= pra nao entrar
    // em loop (esses dois disparam o proprio clearAllAndReload, que
    // redirecionaria de volta pra uma URL com eles ainda presentes).
    const currentParams = new URLSearchParams(window.location.search);
    currentParams.delete('v');
    currentParams.delete('logout');
    currentParams.delete('force');
    const existingQuery = currentParams.toString();
    const query = 'v=' + newVersion + (existingQuery ? '&' + existingQuery : '');
    window.location.replace(targetPath + '?' + query + hashToPreserve);
  }
}

// Detectar logout/force pelos query params
const urlParams = new URLSearchParams(window.location.search);
const isLogout = urlParams.get('logout') || urlParams.get('force');

if (isLogout) {
  console.log('[MAIN] Logout/Force detectado - limpando tudo...');
  clearAllAndReload(Date.now().toString()).then(() => {
    window.history.replaceState({}, document.title, '/');
  });
} else {
  // Se for fluxo de recuperação de senha, pular o version check para
  // não destruir o hash com access_token vindo do email do Supabase
  const isRecoveryFlow =
    sessionStorage.getItem('supabase_recovery') === 'true' ||
    window.location.hash.includes('type=recovery');

  if (isRecoveryFlow) {
    console.log('[MAIN] Fluxo de recovery detectado - pulando version check');
    createRoot(document.getElementById("root")!).render(<App />);
  } else {
  // Verificação de versão remota ANTES de renderizar
  (async () => {
    const localVersion = localStorage.getItem('app_version') || '';
    const remoteVersion = await fetchRemoteVersion(2000);
    
    if (remoteVersion && remoteVersion !== localVersion) {
      console.log('[VERSION] NOVA VERSÃO DETECTADA! Remote:', remoteVersion, 'Local:', localVersion);
      await clearAllAndReload(remoteVersion);
      return;
    }
    
    console.log('[VERSION] Versão atual:', localVersion || 'primeira execução');
    
    // Renderizar app normalmente (sem background interval)
    createRoot(document.getElementById("root")!).render(<App />);
  })();
  }
}
