import { Link } from 'react-router-dom';
import { buttonClasses } from '@/components/ui/button-classes';
import { useTranslation } from '@/i18n';
import { appHomePath, productSwitch } from '@/lib/product-switches';

/** Страница 404: крупный номер, пояснение и два пути назад. */
export function NotFoundPage() {
  const { t } = useTranslation();

  return (
    <div className="relative mx-auto my-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-2 py-16">
      <div className="relative z-10 flex flex-col items-start gap-4">
        <span aria-hidden="true" className="t-display text-[9rem] select-none md:text-[13rem]">
          404
        </span>

        <h1 className="t-page text-balance" style={{ animationDelay: '60ms' }}>
          {t('notFound.title')}
        </h1>

        <p className="max-w-md text-[17px] leading-7 text-muted">{t('notFound.text')}</p>

        <div className="flex flex-wrap items-center gap-3 pt-4">
          <Link to="/" className={buttonClasses({ variant: 'primary', size: 'md' })}>
            {t('notFound.home')}
          </Link>
          <Link
            to={appHomePath()}
            className={buttonClasses({ variant: 'outline', size: 'md', className: 'gap-1.5' })}
          >
            {productSwitch('chat') ? t('notFound.openChat') : t('nav.solutions')}
          </Link>
        </div>
      </div>
    </div>
  );
}
