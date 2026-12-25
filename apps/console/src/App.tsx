import type { User } from 'oidc-client-ts';
import { lazy, Suspense, useEffect, useState } from 'react';

import { AdminBoard } from './Admin';
import { Console } from './Console';
import {
  MANAGEMENT_ROLES,
  noteRenewError,
  OPERATOR_ROLES,
  restoreSession,
  rolesOf,
  sessionLost,
  signIn,
  userManager,
} from './lib/auth';
import { type Backend, realBackend } from './lib/backend';
import { action, t } from './lib/i18n';
import { onNotificationOpen } from './lib/push';
import { clearSoundCheck } from './lib/sound';
import { trainingRequested } from './lib/training-flag';
import { SupervisorBoard } from './Supervisor';

/** T-074: amir panosu `/supervisor` (giriş dönüşü köke düşer; konsoldaki düğmeyle geçilir). */
const SUPERVISOR_PATH = '/supervisor';
/** Yönetim ve çağrı merkezi paneli (amir, yönetici). */
const ADMIN_PATH = '/yonetim';
/** Konsol; `?event=<id>` olayı seçer (bildirim, amir panosu), `?missed=1` cevapsız aramaları açar. */
const CONSOLE_PATH = '/konsol';
/** Sayfayı yenilemeden adrese geç: süren görüşme kopmasın. Görünümü ve `?event=`i popstate dinleyicileri okur. */
function openPath(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
type View = 'console' | 'board' | 'admin';
const viewOf = (path: string): View => (path === SUPERVISOR_PATH ? 'board' : path === ADMIN_PATH ? 'admin' : 'console');

type Phase = { kind: 'loading' } | { kind: 'anonymous'; failed?: boolean } | { kind: 'ready'; user: User };

/** Eğitim modu (?training=1, T-026): üretim derlemesinde modül hiç yoktur. */
const TrainingApp = import.meta.env.PROD ? null : lazy(() => import('./TrainingApp'));

export function App() {
  if (TrainingApp && trainingRequested())
    return (
      <Suspense fallback={null}>
        <TrainingApp />
      </Suspense>
    );
  return <LiveApp />;
}

function LiveApp() {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [backend] = useState(realBackend);
  const [view, setView] = useState<View>(() => viewOf(window.location.pathname));
  const go = (v: View) => openPath(v === 'board' ? SUPERVISOR_PATH : v === 'admin' ? ADMIN_PATH : '/');
  useEffect(() => {
    const pop = () => setView(viewOf(window.location.pathname));
    window.addEventListener('popstate', pop);
    const offPush = onNotificationOpen(openPath);
    return () => {
      window.removeEventListener('popstate', pop);
      offPush();
    };
  }, []);

  useEffect(() => {
    restoreSession()
      .then((user) => {
        setView(viewOf(window.location.pathname)); // giriş dönüşü adresi geri yükledi
        setPhase(user ? { kind: 'ready', user } : { kind: 'anonymous' });
      })
      .catch(() => setPhase({ kind: 'anonymous', failed: true }));
    const loaded = (user: User) => setPhase({ kind: 'ready', user });
    const gone = () => {
      clearSoundCheck(); // yeni oturum yeni vardiya: hoparlör testi yeniden
      setPhase({ kind: 'anonymous' });
    };
    const renewFailed = (e: Error) => {
      noteRenewError(e);
      void sessionLost().then((lost) => lost && gone());
    };
    userManager.events.addUserLoaded(loaded);
    userManager.events.addUserSignedOut(gone);
    userManager.events.addSilentRenewError(renewFailed);
    return () => {
      userManager.events.removeUserLoaded(loaded);
      userManager.events.removeUserSignedOut(gone);
      userManager.events.removeSilentRenewError(renewFailed);
    };
  }, []);

  // Kimlik sunucusu yokken yenileme olayı bir kez gelir: uzatma süresi dolunca giriş ekranı, sunucu dönünce token.
  const ready = phase.kind === 'ready';
  useEffect(() => {
    if (!ready) return;
    const id = setInterval(
      () =>
        void sessionLost().then((lost) => {
          if (!lost) return;
          clearSoundCheck();
          setPhase({ kind: 'anonymous' });
        }),
      30_000,
    );
    return () => clearInterval(id);
  }, [ready]);

  const logout = () => {
    clearSoundCheck();
    void userManager
      .signoutRedirect()
      .catch(() => userManager.removeUser().then(() => setPhase({ kind: 'anonymous' })));
  };

  if (phase.kind === 'loading')
    return (
      <main className="gate">
        <p>{t('O-UI-LOGGING-IN')}</p>
      </main>
    );
  if (phase.kind === 'anonymous') {
    const code = phase.failed ? 'O-UI-LOGIN-FAILED' : 'O-UI-LOGIN';
    return (
      <main className="gate">
        <h1>{t('O-UI-TITLE')}</h1>
        <p>{t(code)}</p>
        <button type="button" className="primary" onClick={() => void signIn()}>
          {action(code)}
        </button>
      </main>
    );
  }
  if (!rolesOf(phase.user).some((r) => OPERATOR_ROLES.includes(r)))
    return (
      <main className="gate">
        <h1>{t('O-UI-TITLE')}</h1>
        <p>{t('O-UI-NO-ROLE')}</p>
        <button type="button" onClick={logout}>
          {action('O-UI-NO-ROLE')}
        </button>
      </main>
    );
  return <Workspace user={phase.user} backend={backend} view={view} go={go} onLogout={logout} />;
}

/**
 * Konsol, amir panosu ve yönetim. Konsol bir kez açıldıysa panoya geçince sökülmez, arkada gizli kalır (T-113): süren
 * görüşme kopmaz, elindeki olayların kilidi yenilenir, alarm ve teklif gelir. Doğrudan açılan pano konsolu kurmaz
 * (mikrofon izni ve hoparlör testi istenmesin).
 */
function Workspace({
  user,
  backend,
  view,
  go,
  onLogout,
}: {
  user: User;
  backend: Backend;
  view: View;
  go(v: View): void;
  onLogout(): void;
}) {
  const p = user.profile;
  const name = String(p.name ?? p.preferred_username ?? '');
  const roles = rolesOf(user);
  const supervisor = roles.includes('SUPERVISOR');
  const manager = roles.some((r) => MANAGEMENT_ROLES.includes(r));
  const board = manager && view === 'admin' ? 'admin' : supervisor && view === 'board' ? 'board' : null;
  const [opened, setOpened] = useState(!board);
  if (!board && !opened) setOpened(true);
  return (
    <>
      {(opened || !board) && (
        <Console
          operator={{ sub: p.sub, name, ...(typeof p.sid === 'string' ? { session: p.sid } : {}) }}
          backend={backend}
          hidden={!!board}
          onShow={() => go('console')}
          onLogout={onLogout}
          {...(supervisor ? { onSupervisor: () => go('board') } : {})}
          {...(manager ? { onAdmin: () => go('admin') } : {})}
        />
      )}
      {board === 'admin' && (
        <AdminBoard backend={backend} operatorName={name} me={p.sub} onBack={() => go('console')} onLogout={onLogout} />
      )}
      {board === 'board' && (
        <SupervisorBoard
          backend={backend}
          operatorName={name}
          onBack={() => go('console')}
          onLogout={onLogout}
          onAdmin={() => go('admin')}
          me={p.sub}
          onOpenEvent={(id) => openPath(`${CONSOLE_PATH}?event=${encodeURIComponent(id)}`)}
          onMissed={() => openPath(`${CONSOLE_PATH}?missed=1`)}
        />
      )}
    </>
  );
}
