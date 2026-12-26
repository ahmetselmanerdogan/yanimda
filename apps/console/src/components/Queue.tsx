import { useEffect } from 'react';

import type { QueueItem } from '../lib/api';
import { t } from '../lib/i18n';
import { deadlineLeftSec, emergencyWaits, isOffered, isOrphan, stateLabel } from '../lib/queue';
import { clock, delayedMin, slaOf } from '../lib/sla';

interface Props {
  items: QueueItem[];
  selected: string | null;
  me: string;
  now: number;
  /** Kilitlerin değerlendirildiği an: bağlantı kopukken kopma anı (bkz. isOrphan). */
  lockNow?: number;
  /** Kuyruğun güncel listesi geldi mi; gelmeden "olay yok" denmez. */
  loaded?: boolean;
  onSelect(id: string): void;
}

/** T-108: "4 dk önce basıldı" (yardım düğmesi) / "algılandı" (düşme, hareketsizlik); zamanında geldiyse null. */
export function delayedText(
  x: { type: string; createdAt: string; signalAt?: string | null },
  now: number,
): string | null {
  const min = delayedMin(x, now);
  return min === null ? null : t(x.type === 'SOS' ? 'O-UI-DELAYED' : 'O-UI-DELAYED-DETECTED', { min });
}

/** T-113: "Yinelenen alarm: 2"; yinelenmediyse (ya da eski API) null. */
export const repeatText = (x: Pick<QueueItem, 'repeatCount'>): string | null =>
  x.repeatCount ? t('O-UI-REPEAT', { n: x.repeatCount }) : null;

/** Seçenek kimliği (aria-activedescendant); önek DOM kimliğini harfle başlatır. */
export const optionId = (eventId: string) => `queue-opt-${eventId}`;

/** Seçili satırı kaydırma alanında görünür yapar (en yakın kenar); scrollIntoView yoksa (jsdom) sessiz. */
export function revealOption(el: Pick<Element, 'scrollIntoView'> | null | undefined): void {
  if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
}

/**
 * E-02 kuyruk: kişi, yaş, öncelik ve tip, kilit, 112 sınırı. Liste Tab ile odaklanır (tabIndex 0); seçili satır
 * aria-activedescendant ile duyurulur. Ok tuşları ve Enter konsolun genel klavye işleyicisindedir (E-10): odak
 * listede de olsa başka yerde de aynı seçimi taşır.
 */
export function QueueList({ items, selected, me, now, lockNow = now, loaded = true, onSelect }: Props) {
  const active = selected && items.some((i) => i.eventId === selected) ? optionId(selected) : undefined;
  // Klavyeyle (ok tuşları) seçilen satır görünür alanda kalsın; liste kaydırılmadan seçim gözden kaçmasın.
  useEffect(() => {
    if (active) revealOption(typeof document === 'undefined' ? null : document.getElementById(active));
  }, [active]);
  return (
    <nav className="queue" aria-label={t('O-UI-QUEUE', { n: items.length })}>
      <h2 className="queue-title">{t('O-UI-QUEUE', { n: items.length })}</h2>
      {items.length === 0 ? (
        <p className="muted pad">{t(loaded ? 'O-UI-QUEUE-EMPTY' : 'O-UI-LOADING')}</p>
      ) : (
        <ul
          role="listbox"
          aria-label={t('O-UI-QUEUE', { n: items.length })}
          tabIndex={0}
          aria-activedescendant={active}
        >
          {items.map((i) => (
            <QueueRow
              key={i.eventId}
              item={i}
              active={i.eventId === selected}
              orphan={isOrphan(i, me, lockNow)}
              me={me}
              now={now}
              onSelect={onSelect}
            />
          ))}
        </ul>
      )}
    </nav>
  );
}

function QueueRow({
  item,
  active,
  orphan,
  me,
  now,
  onSelect,
}: {
  item: QueueItem;
  active: boolean;
  orphan: boolean;
  me: string;
  now: number;
  onSelect(id: string): void;
}) {
  const sla = slaOf(item, null, undefined, now);
  const lock = orphan
    ? t('O-UI-ROW-ORPHAN')
    : item.lockedBy
      ? item.lockedBy === me
        ? t('O-UI-MINE')
        : t('O-UI-LOCKED-BY')
      : null;
  const overdue = sla.claimLeftSec !== undefined && sla.claimLeftSec < 0;
  const left112 = deadlineLeftSec(item, now);
  const passed = left112 !== undefined && left112 < 0;
  const delayed = delayedText(item, now);
  const repeat = repeatText(item);
  return (
    <li
      role="option"
      id={optionId(item.eventId)}
      aria-selected={active}
      className={`queue-row p${item.priority}${active ? ' active' : ''}${overdue ? ' overdue' : ''}${passed ? ' deadline-passed' : ''}${orphan ? ' orphan' : ''}`}
      data-event-id={item.eventId}
      onClick={() => onSelect(item.eventId)}
    >
      <strong className="queue-name">{item.person?.displayName ?? t('O-UI-PERSON-UNKNOWN')}</strong>
      <time dateTime={item.createdAt}>{clock(sla.ageSec)}</time>
      <span className="queue-type">
        <span className={`prio p${item.priority}`}>{t('O-UI-PRIORITY', { n: item.priority })}</span>
        <span>{t(`O-TYPE-${item.type}`)}</span>
        {item.isTest && <span className="badge-test">{t('O-UI-TEST')}</span>}
      </span>
      <span className={orphan ? 'row-orphan' : item.lockedBy === me ? 'row-mine' : 'row-state'}>
        {isOffered(item, now) ? t('O-UI-STATE-OFFERED') : (lock ?? t(stateLabel(item, now)))}
      </span>
      {left112 !== undefined && (
        <span className="row-112">
          {passed ? t('O-UI-ROW-112-PASSED') : t('O-UI-ROW-112', { time: clock(left112) })}
        </span>
      )}
      {emergencyWaits(item) && <span className="row-emergency">{t('O-UI-ROW-EMERGENCY')}</span>}
      {repeat && <span className="row-repeat">{repeat}</span>}
      {delayed && <span className="row-delayed">{delayed}</span>}
    </li>
  );
}
