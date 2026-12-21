import { useEffect } from 'react';
import { link, navigate, usePortal, useRoute, type Route } from './hooks.tsx';
import { OnboardingPage } from './pages/OnboardingPage.tsx';
import { DemandsPage } from './pages/DemandsPage.tsx';
import { DraftPage } from './pages/DraftPage.tsx';
import { DemandDetailPage } from './pages/DemandDetailPage.tsx';
import { MailboxPage } from './pages/MailboxPage.tsx';
import { LogPage } from './pages/LogPage.tsx';
import { Badge } from './components/ui.tsx';

const NAV: Array<{ page: Route['page']; label: string }> = [
  { page: 'demands', label: '需求' },
  { page: 'mailbox', label: '密信箱' },
  { page: 'log', label: '透明日志' },
  { page: 'onboarding', label: '机构与设置' },
];

export function App() {
  const route = useRoute();
  const { state } = usePortal();
  // The organisation is the unit of everything here: without a wallet only onboarding makes sense.
  const page = state.wallet ? route.page : 'onboarding';
  useEffect(() => {
    if (!state.wallet && route.page !== 'onboarding') navigate('/onboarding');
  }, [state.wallet, route.page]);

  return (
    <div className="shell">
      <aside className="side">
        <div className="side__brand">
          <span className="side__logo" aria-hidden="true">
            LM
          </span>
          <span>
            LifeMesh
            <small>B 端需求门户</small>
          </span>
        </div>
        <nav aria-label="主导航">
          {NAV.map((item) => (
            <a key={item.page} href={link(item.page)} className={page === item.page ? 'is-active' : ''}>
              {item.label}
            </a>
          ))}
        </nav>
        <div className="side__foot">
          {state.wallet ? (
            <>
              <div>中继树大小：{state.relayHealth?.ok ? state.relayHealth.treeSize : '—'}</div>
              <div>
                {state.relayHealth?.ok ? <Badge tone="ok">中继在线</Badge> : <Badge tone={state.relayHealth ? 'bad' : 'neutral'}>{state.relayHealth ? '中继不可达' : '检查中…'}</Badge>}
              </div>
            </>
          ) : (
            <div>私钥只保存在此浏览器。中继零知识：它只看到签名、公钥与密文。</div>
          )}
        </div>
      </aside>
      <main className="main">{render(page, route.param)}</main>
    </div>
  );
}

function render(page: Route['page'], param: string | undefined) {
  switch (page) {
    case 'onboarding':
      return <OnboardingPage />;
    case 'demands':
      return <DemandsPage />;
    case 'draft':
      return <DraftPage draftId={param ?? ''} />;
    case 'demand':
      return <DemandDetailPage demandId={param ?? ''} />;
    case 'mailbox':
      return <MailboxPage dropDemandId={param} />;
    case 'log':
      return <LogPage />;
    default:
      return null;
  }
}
