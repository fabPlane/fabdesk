import type { Locale } from "./locales";
import type { Message } from "./en";
import { en } from "./en";
import { ja } from "./ja";
import { de } from "./de";
import { es } from "./es";
import { fr } from "./fr";
import { zh } from "./zh";
import { ko } from "./ko";
import { pt } from "./pt";
import { it } from "./it";
import { pl } from "./pl";
import { hi } from "./hi";
import { th } from "./th";

export type { Message };
export const catalogs: Record<Locale, Record<Message, string>> = { en, ja, de, es, fr, zh, ko, pt, it, pl, hi, th };
