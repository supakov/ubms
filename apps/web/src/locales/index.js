import en from './en.json';
import cs from './cs.json';
import de from './de.json';
import es from './es.json';
import fr from './fr.json';
import it from './it.json';
import nl from './nl.json';
import pl from './pl.json';
import pt from './pt.json';
import tr from './tr.json';
import ru from './ru.json';
import uk from './uk.json';
import kitCs from '@ubms/ui/locales/cs.json';
import kitDe from '@ubms/ui/locales/de.json';
import kitEs from '@ubms/ui/locales/es.json';
import kitFr from '@ubms/ui/locales/fr.json';
import kitIt from '@ubms/ui/locales/it.json';
import kitNl from '@ubms/ui/locales/nl.json';
import kitPl from '@ubms/ui/locales/pl.json';
import kitPt from '@ubms/ui/locales/pt.json';
import kitTr from '@ubms/ui/locales/tr.json';
import kitRu from '@ubms/ui/locales/ru.json';
import kitUk from '@ubms/ui/locales/uk.json';

/**
 * Register all translation catalogs. English source strings are the keys; `en.json` only holds
 * plural forms. The UI kit ships its own catalogs, the app catalogs cover the app, the BMS core
 * catalogs and the drivers.
 * @param {ReturnType<typeof import('@ubms/ui').createI18n>} i18n
 */
export function registerTranslations(i18n) {
  i18n.register('en', en);
  i18n.register('cs', { ...kitCs, ...cs });
  i18n.register('de', { ...kitDe, ...de });
  i18n.register('es', { ...kitEs, ...es });
  i18n.register('fr', { ...kitFr, ...fr });
  i18n.register('it', { ...kitIt, ...it });
  i18n.register('nl', { ...kitNl, ...nl });
  i18n.register('pl', { ...kitPl, ...pl });
  i18n.register('pt', { ...kitPt, ...pt });
  i18n.register('tr', { ...kitTr, ...tr });
  i18n.register('ru', { ...kitRu, ...ru });
  i18n.register('uk', { ...kitUk, ...uk });
}
