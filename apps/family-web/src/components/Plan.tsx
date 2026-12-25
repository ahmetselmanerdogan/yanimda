import type { Plan } from '@/lib/api';
import { formatPrice } from '@/lib/flow';
import { t } from '@/lib/i18n';
import { splitLead, splitList } from '@/lib/present';

import { Icon } from './Icon';

export function Price({ plan, large = false }: { plan: Plan; large?: boolean }) {
  return (
    <p className={large ? 'price large' : 'price'}>
      <strong>{formatPrice(plan.amountMinor, plan.currency, plan.currency === 'USD' ? 'en-US' : 'tr-TR')}</strong>
      <span> {t(`F-WEB-PER-${plan.interval}`)}</span>
    </p>
  );
}

/** Paketin içeriği (iki pakette aynı): maddeler. */
export function Includes() {
  return (
    <ul className="includes">
      {splitList(t('F-WEB-PLAN-INCLUDES')).map((x) => (
        <li key={x}>
          <Icon name="check" size={20} />
          <span>{x}</span>
        </li>
      ))}
    </ul>
  );
}

/** Deneme süresi: ilk cümle öne çıkar, koşullar altında ve her zaman açıkta. */
export function Trial({ days }: { days: number }) {
  const { lead, rest } = splitLead(t('F-WEB-TRIAL', { days }));
  return (
    <div className="trial">
      <Icon name="calendar" />
      <p>
        <strong>{lead}</strong> {rest}
      </p>
    </div>
  );
}

/** Hizmetin sınırları: satın almadan önce, içeriğin yanında. */
export function Limits({ id }: { id: string }) {
  return (
    <section className="limits" aria-labelledby={id}>
      <h3 id={id}>{t('F-WEB-LIMITS-TITLE')}</h3>
      <p>{t('F-WEB-LIMITS')}</p>
    </section>
  );
}

/** Geniş ekranda formun yanında duran sipariş özeti. */
export function Summary({ plan, trialDays }: { plan: Plan; trialDays: number }) {
  return (
    <div className="card summary">
      <h2>{t(plan.nameCode)}</h2>
      <Price plan={plan} large />
      <Includes />
      <Trial days={trialDays} />
    </div>
  );
}

/** Dar ekranda formun üstünde tek satır: paket ve fiyat. */
export function SummaryStrip({ plan }: { plan: Plan }) {
  return (
    <div className="strip">
      <span>{t(plan.nameCode)}</span>
      <Price plan={plan} />
    </div>
  );
}
