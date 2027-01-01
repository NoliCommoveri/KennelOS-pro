// registryCountries.js — which country a registry code belongs to (Dog Titles
// Field Plan D7, D8; docs/KennelOS_Registry_Title_Facts.md §1).
// Pure and import-free, like pedigreeParse.js: the chart reader and dogTitles.js
// both import it, and it's tested directly (tests/registryCountries.test.js).
//
// The map is the FCI's list of studbook and appendix initials (footer 28-09-26),
// older codes still seen on pedigrees, and the main non-FCI registries. Codes are
// written as printed; matching drops dots and a trailing hyphen and ignores case
// (normCode), and always takes the whole code, so KC never matches KCC or KCU.
//
// Off the map on purpose (an unmapped code leaves the country blank):
// - CKC: both the Canadian and the Continental Kennel Club
// - KCSB: a third-party abbreviation, not the Kennel Club's own
// - Bahrain/Bolivia (K.C.B., KCB N, KCB A, KCB, LPB), Costa Rica (ACC, CR), Cuba
//   (FCC, LGC) and FCG / F.C.G. (Georgia and Guatemala): rows the fact check
//   couldn't place for certain
// - single letters other than S (Sweden's old studbook code)

export const REGISTRY_COUNTRIES = Object.freeze({
  'South Africa': ['ZA'],
  Albania: ['PSH', 'PKSH'],
  Germany: ['VDH'],
  Argentina: ['FCA', 'FCAI'],
  Armenia: ['ADLA', 'AM'],
  Australia: ['ANKC'],
  Austria: ['ÖHZB', 'ÖHZB Reg.'],
  Azerbaijan: ['AKU'],
  Belgium: ['LOSH', 'ALSH', 'RISH', 'ALSH/RISH'],
  Belarus: ['BCU', 'BCU/Rg'],
  'Bosnia-Herzegovina': ['BHR'],
  Brazil: ['CBKC'],
  Bulgaria: ['PK', 'HPA', 'HPB'],
  Chile: ['KCC'],
  China: ['CKU'],
  Cyprus: ['CYKC'],
  Colombia: ['LOC'],
  Croatia: ['HR', 'HUR'],
  Denmark: ['DKK', 'DK', 'DKX-REG'],
  Egypt: ['EKF', 'EKF.R'],
  'El Salvador': ['ES-E', 'ES-F', 'ES-P'],
  'United Arab Emirates': ['AESKC', 'AESKC.REG'],
  Ecuador: ['LER', 'LES'],
  Spain: ['LOE', 'RRC'],
  Estonia: ['EST'],
  'United States': ['AKC', 'UKC'],
  Finland: ['SF', 'FIN', 'FI', 'EJ', 'ER'],
  France: ['LOF'],
  Georgia: ['GEO'],
  Ghana: ['KUG', 'KUG-AP'],
  Gibraltar: ['GKC'],
  Greece: ['BEA', 'BEK', 'GR-F', 'GR-N', 'BEA 1', 'BEA 2', 'BEA 3'],
  Honduras: ['ACH'],
  Hungary: ['MET'],
  India: ['KCI'],
  Indonesia: ['INA'],
  Iran: ['IR', 'IRAPP'],
  Ireland: ['IKC'],
  Iceland: ['IS', 'ISO'],
  Israel: ['ISBR', 'ISAP'],
  Italy: ['LOI', 'ROI', 'LIR', 'RSR'],
  Japan: ['JKC', 'JAX'],
  Jordan: ['JoKC', 'JoKC.AP'],
  Kazakhstan: ['UCK', 'UCK R'],
  Kyrgyzstan: ['UCKR', 'UCKR R'],
  Kosovo: ['RKS', 'KOS'],
  Kuwait: ['KKC-F', 'KKC-A'],
  Latvia: ['LV', 'LV-Reg'],
  Lebanon: ['KCL', 'AKCLSB'],
  Lithuania: ['LSVK', 'RLŠVK'],
  Luxembourg: ['LOL'],
  'North Macedonia': ['MR'],
  Madagascar: ['LOMAD', 'LA/LOMAD'],
  Malaysia: ['MKA'],
  Malta: ['MKC'],
  Morocco: ['LMO', 'RIM'],
  Mexico: ['FCM', 'GA', 'MA'],
  Moldova: ['UCHM'],
  Monaco: ['LOM'],
  Mongolia: ['MKF'],
  Montenegro: ['MNE'],
  Myanmar: ['MYKC', 'PBC'],
  Nicaragua: ['NIC-F', 'NIC-E', 'NIC-P'],
  Nigeria: ['NG', 'NG-BS', 'NG-A', 'NB-B'],
  Norway: ['NO', 'ANO'],
  'New Zealand': ['NZKC'],
  Pakistan: ['KP'],
  Panama: ['LCP', 'RIP'],
  Paraguay: ['PKC', 'RG', 'RIPY'],
  Netherlands: ['NHSB', 'NHSB.BIJL.'],
  Peru: ['KCP'],
  Philippines: ['PCC'],
  Poland: ['PKR.', 'PKR.NP', 'PKR', 'PKR.KW', 'KW'],
  'Puerto Rico': ['FCPR'],
  Portugal: ['LOP', 'RI'],
  'South Korea': ['ROK'],
  'Dominican Republic': ['FCD'],
  'Czech Republic': ['CMKU', 'ČLP', 'N Reg', 'Z Reg', 'P Reg', 'R CMKU', 'R ČLP'],
  // ACR is the national club, printed before its COR studbook code ("ACR COR A 56-17/140").
  Romania: ['COR', 'ACR'],
  'United Kingdom': ['KC'],
  Russia: ['RKF', 'RKF R.'],
  'San Marino': ['LOSM', 'RISM'],
  // KSS (the Serbian kennel union) prints before the JR studbook code on Serbian
  // charts ("KSS JR 71592 BST"), so it maps too.
  Serbia: ['JR', 'JUR', 'KSS'],
  Singapore: ['SKC'],
  Slovakia: ['SPKP', 'SHPK', 'SUCHNO', 'SPKP Reg.', 'SPKP RG'],
  Slovenia: ['SLR', 'SPR'],
  'Sri Lanka': ['KASL', 'BV'],
  Sweden: ['SE', 'S', 'REGV', 'SX', 'AS'],
  Switzerland: ['LOS', 'SHSB', 'LOS A0', 'SHSB A0'],
  Taiwan: ['K.C.T.'],
  Thailand: ['KCTH'],
  Tunisia: ['LOT', 'LOTA'],
  Turkey: ['KIF-', 'KIF-GSB-'],
  Ukraine: ['UKU.', 'UKU.R.'],
  Uruguay: ['KCU'],
  Uzbekistan: ['KFU'],
  Venezuela: ['FCV'],
  Vietnam: ['SPH', 'SPSPH']
});

// A code as matched: uppercased, dots dropped, a trailing hyphen dropped, spaces
// evened out. "K.C.T." → "KCT", "RKF R." → "RKF R", "KIF-" → "KIF".
export const normCode = (code) => String(code ?? '').toUpperCase().replace(/\./g, '')
  .replace(/\s+/g, ' ').trim().replace(/-$/, '');

// Each country's registry by its own name, in plain letters with no accents (the owner,
// 2027-01-01): the FCI's list of members (fci.be/en/members, read that day), less any
// initials or translation after the name, and shortened for France and Finland. The United
// Kingdom's is the club's own (The Royal Kennel Club since 2024). Left out: AKC and UKC,
// known by their initials, and Jordan, which the list doesn't have.
export const REGISTRY_NAMES = Object.freeze({
  'South Africa': 'Kennel Union of Southern Africa',
  Albania: 'Federata Kinologjike e Shqiperise',
  Germany: 'Verband fur das Deutsche Hundewesen',
  Argentina: 'Federacion Cinologica Argentina',
  Armenia: "Armenian Dog-Lovers' Association",
  Australia: 'Dogs Australia',
  Austria: 'Osterreichischer Kynologenverband',
  Azerbaijan: 'Kennel Union of the Republic of Azerbaijan',
  Belgium: 'Union Royale Cynologique Saint Hubert',
  Belarus: 'Belorussian Cynological Union',
  'Bosnia-Herzegovina': 'Kinoloski Savez u Bosni i Hercegovini',
  Brazil: 'Confederacao Brasileira de Cinofilia',
  Bulgaria: 'Bulgarian National Federation of Cynology',
  Chile: 'Kennel Club de Chile',
  China: 'China Kennel Union',
  Cyprus: 'Cyprus Kennel Club',
  Colombia: 'Asociacion Club Canino Colombiano',
  Croatia: 'Hrvatski Kinoloski Savez',
  Denmark: 'Dansk Kennel Klub',
  Egypt: 'Egyptian Kennel Federation',
  'El Salvador': 'Asociacion Canofila Salvadorena',
  'United Arab Emirates': 'Sharjah Kennel Centre',
  Ecuador: 'Asociacion Ecuatoriana de Registros Caninos',
  Spain: 'Real Sociedad Canina de Espana',
  Estonia: 'Eesti Kennelliit',
  Finland: 'Suomen Kennelliitto',
  France: 'Societe Centrale Canine',
  Georgia: 'Federation Cynologique de Georgie',
  Ghana: 'Kennel Union of Ghana',
  Gibraltar: 'Gibraltar Kennel Club',
  Greece: 'Kennel Club of Greece',
  Honduras: 'Asociacion Canofila de Honduras',
  Hungary: 'Magyar Ebtenyesztok Orszagos Egyesuleteinek Szovetsege',
  India: 'Kennel Club of India',
  Indonesia: 'Perkumpulan Kinologi Indonesia',
  Iran: 'Iran Kennel Club',
  Ireland: 'Irish Kennel Club',
  Iceland: 'Icelandic Kennel Club',
  Israel: 'Israel Kennel Club',
  Italy: 'Ente Nazionale della Cinofilia Italiana',
  Japan: 'Japan Kennel Club',
  Kazakhstan: 'Union of Cynologists of Kazakhstan',
  Kyrgyzstan: 'Union of Cynologists of Kyrgyz Republic',
  Kosovo: 'Federata Kinologjike e Kosoves',
  Kuwait: 'Kuwait Kennel Club',
  Latvia: 'Latvijas Kinologiska Federacija',
  Lebanon: 'The Kennel Club of Lebanon',
  Lithuania: 'Lietuvos Kinologu Draugija',
  Luxembourg: 'Federation Cynologique Luxembourgeoise',
  'North Macedonia': 'Kennel Association of the Republic of Macedonia',
  Madagascar: 'Association des Cynophiles de Madagascar',
  Malaysia: 'Malaysian Kennel Association',
  Malta: 'Malta Kennel Club',
  Morocco: 'Societe Centrale Canine Marocaine',
  Mexico: 'Federacion Canofila Mexicana',
  Moldova: 'Uniunea Chinologica din Moldova',
  Monaco: 'Societe Canine de Monaco',
  Mongolia: 'Mongolian Kynological Federation',
  Montenegro: 'Kinoloski Savez Crne Gore',
  Myanmar: 'Myanmar Kennel Club',
  Nicaragua: 'Asociacion Canina Nicaraguense',
  Nigeria: 'Canine Owners & Breeders Association, Nigeria',
  Norway: 'Norsk Kennel Klub',
  'New Zealand': 'Dogs New Zealand',
  Pakistan: 'Kennel Club of Pakistan',
  Panama: 'Club Canino de Panama',
  Paraguay: 'Paraguay Kennel Club',
  Netherlands: 'Raad van Beheer op Kynologisch Gebied in Nederland',
  Peru: 'Kennel Club Peruano',
  Philippines: 'Philippine Canine Club, Inc.',
  Poland: 'Zwiazek Kynologiczny w Polsce',
  'Puerto Rico': 'Federacion Canofila de Puerto Rico',
  Portugal: 'Clube Portugues de Canicultura',
  'South Korea': 'Korea Kennel Federation',
  'Dominican Republic': 'Federacion Canina Dominicana',
  'Czech Republic': 'Ceskomoravska Kynologicka Unie',
  Romania: 'Asociatia Chinologica Romana',
  'United Kingdom': 'The Royal Kennel Club',
  Russia: 'Russian Kynological Federation',
  'San Marino': 'Kennel Club San Marino',
  Serbia: 'Kinoloski Savez Republike Srbije',
  Singapore: 'Singapore Kennel Club',
  Slovakia: 'Slovenska Kynologicka Jednota',
  Slovenia: 'Kinoloska zveza Slovenije',
  'Sri Lanka': 'The Kennel Association of Lanka',
  Sweden: 'Svenska Kennelklubben',
  Switzerland: 'Schweizerische Kynologische Gesellschaft',
  Taiwan: 'Kennel Club of Taiwan',
  Thailand: 'The Kennel Association of Thailand',
  Tunisia: 'Centrale Canine Tunisienne',
  Turkey: 'Kopek Irklari ve Kinoloji Federasyonu',
  Ukraine: 'Ukrainian Kennel Union',
  Uruguay: 'Kennel Club Uruguayo',
  Uzbekistan: 'Kynological Federation of Uzbekistan',
  Venezuela: 'Federacion Canina de Venezuela',
  Vietnam: 'Vietnam Kennel Association'
});
// A studbook of its own rather than the country's club: its code stays as written.
const OWN_BOOK = new Set(['SUCHNO']);

// How a code or a name is looked up: normCode, with accents dropped ("RLŠVK" = "RLSVK").
const lookupKey = (text) => normCode(String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

const BY_CODE = new Map(); // a code's or a registry name's key → its country
const NAME_OF = new Map(); // the same → the registry's name
for (const [country, codes] of Object.entries(REGISTRY_COUNTRIES)) {
  const name = REGISTRY_NAMES[country];
  for (const c of [...codes, ...(name ? [name] : [])]) {
    BY_CODE.set(lookupKey(c), country);
    if (name && !OWN_BOOK.has(c)) NAME_OF.set(lookupKey(c), name);
  }
}

// A registry by its name: "KSS" or "JR" → "Kinoloski Savez Republike Srbije". Whatever
// isn't on the list (AKC, UKC, CKC, one typed her own way) comes back as it was, trimmed.
export const registryName = (text) => NAME_OF.get(lookupKey(text)) || String(text ?? '').trim();

// The country a registry code, or a registry's name, belongs to, or '' when it's not on the map.
export function countryOfRegistry(code) {
  const k = lookupKey(code);
  return (k && BY_CODE.get(k)) || '';
}

// ISO 3166 alpha-3 codes → country name, for the bracketed country an AKC
// Certified Pedigree prints on a dog born abroad ("(SRB)"). Names match the map's.
export const ISO3_COUNTRIES = Object.freeze({
  ZAF: 'South Africa', ALB: 'Albania', DEU: 'Germany', ARG: 'Argentina', ARM: 'Armenia',
  AUS: 'Australia', AUT: 'Austria', AZE: 'Azerbaijan', BHR: 'Bahrain', BEL: 'Belgium',
  BLR: 'Belarus', BOL: 'Bolivia', BIH: 'Bosnia-Herzegovina', BRA: 'Brazil', BGR: 'Bulgaria',
  CAN: 'Canada', CHL: 'Chile', CHN: 'China', CYP: 'Cyprus', COL: 'Colombia',
  CRI: 'Costa Rica', HRV: 'Croatia', CUB: 'Cuba', DNK: 'Denmark', EGY: 'Egypt',
  SLV: 'El Salvador', ARE: 'United Arab Emirates', ECU: 'Ecuador', ESP: 'Spain', EST: 'Estonia',
  USA: 'United States', FIN: 'Finland', FRA: 'France', GEO: 'Georgia', GHA: 'Ghana',
  GIB: 'Gibraltar', GRC: 'Greece', GTM: 'Guatemala', HND: 'Honduras', HUN: 'Hungary',
  IND: 'India', IDN: 'Indonesia', IRN: 'Iran', IRL: 'Ireland', ISL: 'Iceland',
  ISR: 'Israel', ITA: 'Italy', JPN: 'Japan', JOR: 'Jordan', KAZ: 'Kazakhstan',
  KGZ: 'Kyrgyzstan', XKX: 'Kosovo', KWT: 'Kuwait', LVA: 'Latvia', LBN: 'Lebanon',
  LTU: 'Lithuania', LUX: 'Luxembourg', MKD: 'North Macedonia', MDG: 'Madagascar', MYS: 'Malaysia',
  MLT: 'Malta', MAR: 'Morocco', MEX: 'Mexico', MDA: 'Moldova', MCO: 'Monaco',
  MNG: 'Mongolia', MNE: 'Montenegro', MMR: 'Myanmar', NIC: 'Nicaragua', NGA: 'Nigeria',
  NOR: 'Norway', NZL: 'New Zealand', PAK: 'Pakistan', PAN: 'Panama', PRY: 'Paraguay',
  NLD: 'Netherlands', PER: 'Peru', PHL: 'Philippines', POL: 'Poland', PRI: 'Puerto Rico',
  PRT: 'Portugal', KOR: 'South Korea', DOM: 'Dominican Republic', CZE: 'Czech Republic', ROU: 'Romania',
  GBR: 'United Kingdom', RUS: 'Russia', SMR: 'San Marino', SRB: 'Serbia', SGP: 'Singapore',
  SVK: 'Slovakia', SVN: 'Slovenia', LKA: 'Sri Lanka', SWE: 'Sweden', CHE: 'Switzerland',
  TWN: 'Taiwan', THA: 'Thailand', TUN: 'Tunisia', TUR: 'Turkey', UKR: 'Ukraine',
  URY: 'Uruguay', UZB: 'Uzbekistan', VEN: 'Venezuela', VNM: 'Vietnam'
});

// A country as printed → its name: an ISO alpha-3 code becomes the country
// ("SRB" → "Serbia"), anything else stays as printed ("Canada").
export function countryName(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return ISO3_COUNTRIES[t.toUpperCase()] || t;
}

// A registry as shown to her: a foreign code with its country, "MET (Hungary)".
// Plain for AKC and UKC, a code off the map, or when `shown` (the dog's country of
// origin, already on the same screen) says it.
export function registryLabel(code, shown = '') {
  const c = countryOfRegistry(code);
  const t = String(code ?? '').trim();
  return c && c !== 'United States' && c !== String(shown || '').trim() ? `${t} (${c})` : t;
}

export const DEFAULT_HOME_COUNTRY = 'United States';
const OWN = new Set(['owned', 'co_owned']);

// Her home country (D7): the country of the registry most of her own dogs
// (owned or co-owned, not pedigree-only, not archived) use, else the United
// States. A tie goes to the United States when it's among them, else A–Z.
export function homeCountry(dogs) {
  const counts = new Map();
  for (const d of dogs || []) {
    if (!d || d.pedigree_only || d.is_archived || !OWN.has(d.ownership_type)) continue;
    const c = countryOfRegistry(d.registry);
    if (c) counts.set(c, (counts.get(c) || 0) + 1);
  }
  if (!counts.size) return DEFAULT_HOME_COUNTRY;
  const top = Math.max(...counts.values());
  const best = [...counts].filter(([, n]) => n === top).map(([c]) => c);
  return best.includes(DEFAULT_HOME_COUNTRY) ? DEFAULT_HOME_COUNTRY : best.sort()[0];
}
