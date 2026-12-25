import { createHash } from 'node:crypto';

// Recognises a helper script an earlier installer wrote, as opposed to one edited by hand. This file
// imports only node: builtins, so scripts/test can load it without a build.

export type LegacyScriptName = 'haive' | 'uninstall.sh' | 'haive.ps1' | 'uninstall.ps1';

// sha256 of each normalised output, produced by rendering every installer revision in git history.
// A hash is never removed: an install made by that revision may still hold the script.
export const LEGACY_SCRIPT_HASHES: Readonly<Record<LegacyScriptName, ReadonlySet<string>>> =
  Object.freeze({
    haive: new Set([
      '0640e5a1a4bbfec017420d936fe74e132c5e4835be9fb03ff1d259c8197281b9',
      '06f0bc04146bd38c4806cf09c84ae27d00cab56e6f815c2ca5e96d90e3caafd8',
      '11754b147d0cdbc2dbd1ac3ec57268d1cce03c097ea8f2ebb3207b879021d09d',
      '1ec01c1acc3bd547a9b149643b5ae33f2a2f6dbf230d8428fddac52e1700114f',
      '23c7e68cce744ba08315ca9f2428a05635a32a42345acb55d6dd7fad9d2dc902',
      '2aff0b8123d076c476bca1de92c165e8d5a04e4f2cc2242c10ad9653abc45148',
      '2cd9b9428fa4a8484c8f4e83f5b9c19693bd3c6868bdd3c0b3c6c464e450bdf2',
      '3a3d87581cf55b99d3baca7d6ff9fb9ae9a7d08bcb9571a409421c596bb5f2ca',
      '3bdc61f2b6c569479ede3417d1696a8f8428579cb6f58329341bab2d931120f9',
      '3f3c747468403592a7a510b7bc72bc4df1137f653af94876a9734b0e7ed87fdb',
      '471f4a43a4244406c50fbc92a38e7712858713dffb326af7a6ada088addd67e7',
      '47b0744db6a569c9f05d6ec95ca0c40ba90d4cff371b8fc975b95801770fbfcf',
      '566e84f0ae2cea6e9f3563d5b997bdbe1b1d8574a34a67ea8d2662d9f4fa5841',
      '5a7585c7cbfd903c2e5842908c8207288377bc06e6a76e77ff44c9fac2654668',
      '65992e67b9d58ec82859a3330c3aa93fbf576ba4cd459e78b0ef65c11e1d23fa',
      '6d195db451c77da4c207dda034f60b264466e411fdf5f964fac1ff1286aa3e6c',
      '70363e7e1f3c517dab17e2e8ca8c998bd9cc5abce972476af8fe6711efb92f5f',
      '73a3c6e435e8adfba6b9adf81c9828467e81f2476d01e33dbeaaf95957c8933b',
      '79b51bbfba83e42d2616920f3efa0c42b2e78d3304869545a13d9e51f6336434',
      '7d19ad56c9a56515915c194403768beb08a4a01fceed311e8ba6efdce26c25c1',
      '8808345d889fd6d09d091db3050bc3f9c4f2a6eb0876ade0d0a4a4dde7275a68',
      '88f6f71f399b98406132ae09fd9dd170e22070c11461fd6c8cd509eda1dfb35a',
      '88fb89934c89a274efc8e47a78fca417cec069a84883d9f355b3ddda6f3f4d9b',
      '8be0c405eae5d056e77949a29196865d225d5333ff2e762f86001d52f079523c',
      '9226b22362c94ff10fe8bcec16d1dd395ace4ecec27936d9532c3fc4d26dc1f6',
      '98dac7e63592dd7963705441b012e54394c390f7064b9b8ac598a51caf6197f1',
      'aabbaee30f095f4299c7a280cde246d58f920ccaf76b3ebf49f1cd4ea67edfbc',
      'ad1cea8b1ae0f4f4e450248dc85178a9f5b1fa6d2ab024014d65aa876b2c0ad0',
      'b05b2439bdcc61c829c23913beffa9aae1b1151e7dbf081f2be788da7aeb37b3',
      'cc81661408237ffb7deb3648ff24ca36bcc0ec15a525159ca4a0d32daeb9ffe6',
      'd471ad9aebdcc05d7fd9099be072b921fe51888891471724db5b135bed6e2b75',
      'd57e999dce039c7ef23c99fc3ca58b8138c9d9a980e3faa47414ea5f7ed0be28',
      'da9ebb6275bab3df7512e161b8726b774c64da301cba521d903b24a5e068add3',
      'dd070b09c4879dfd9bf350155c233f72f419792c5f6cc647c81413ee3acae61b',
      'f6ae86c46177da3780d01d6b0317104feaf52577c6e1e3c65fab8bfb8ec55608',
      'fdc685abce78c1c5e3b0026e2ad42f681e2288809961c7e6568ba96a5283584b',
    ]),
    'uninstall.sh': new Set([
      '38922cacfa6219e71ddff8e2feff502c7ddfd033daef44c945cc15714c29e0e3',
      '4a8f4c8e36cfac6b6b363d9a7feaa588b9092a2864cf21ffc67a4e9f74919d6f',
      '6a2fee3c7431b3a04024f4176199de61349afc272edebdaccb8df6c19756a2ac',
      '6d8242168d100472d5c89f2da0cac8b17d7a7e9ee29ca6afa1b97bddb21f86aa',
      '89da4f2aff57e455da09ece3179721fca8546c813cdf729bb78ebf43c5e0ac74',
      'b2aff24598db048ee519865d859d0c4f0af642c4d2671c266b396df8f313ff95',
      'c2b0e2a36faacd5ae2fe7b3923750f898024ca8ed10db4ba77e3df1990113f3b',
      'c4b844a0613d7c6475e27f605bae89d8fbcdcfce0d73f31c1a52ba05864c68f2',
      'c8b1ac3906aac21d5e4f15122a41f25774710126f0720d69b7b85b1e6807805a',
    ]),
    'haive.ps1': new Set([
      '0e55bea6f8af755a99f4d4852b72b5178e3655025767d6f9f2469dd8ad5f3347',
      '2036c84cb115477be732dafae364224dff98015e4e4eb11e12c0c124c97f708c',
      '24037ab7eeab355a383889c920d01c9e0ae83267b5c533a1951e5b55261a2838',
      '49cc4dbd6312dc3ec155ee06a0c052bfe53167d9b3a2dd71e3ab5264fd226a90',
      '647d953b106ff347f03d4ff547ff434069a41e5a1c65b486a60f7b8b400f22ac',
      'b14e906a962f6cda4b063b0a0c94b612941b16f19265e4579e7adde436eb5a71',
      'e32f105b9bfe8433c2f65b40359c398bb61c8a7a1320509c5e2e24691e62c917',
      'e3be222bf810b4337c4e8bf4ad599ce1b070697475511f9279fcf0f2fcdb5491',
      'e51a233395cf60f0d1ca3772adf7382977c4e484dc1515dda60473bde68244ac',
      'e93a659aafd78eaf4e6a5aebde5e500b24b40e89f24bf1db025ae7a133694ced',
    ]),
    'uninstall.ps1': new Set([
      '14d98d6bbd8f38a0edc63af8aad524ab9279f025b2aa512d2ab1642583611856',
      '5041013568727ab895f7cc5a289c5a1d5cfd6402b3a70b7bd4294548e179384f',
      '5e1c39cf004bdaba99a57f637b1590564dc63821f4d0ba1c6bf3c2a78dfef298',
      '70509d86e51e5bd8b3d44dca24bd1bd3e9dfc8b509f29073dd50761a0368f099',
      '8c733952fec14a1ce432986d2697b0a313739ba5816a04afd451c90b71b47490',
      '95ee49f8e1507e58acb350755078d9f318b30b5db85f9f3c0e088d3db240fcd2',
      'e2cc28823c307fe20baac48ee1e7831f4eba2a960599f53778932b60969aab7c',
      'ea7025c1947ed6391d0895affcc5c2e8f0e421be684714114fd4bfa621213608',
      'ed24a8f8d94d5666e74ef496d740516ac8ddd0fb23be1c6aaf991181096ac2b1',
      'f9152d5e264905041c6577edfeb339e328108a996550a5df4fad1e38567a4be9',
    ]),
  });

// The one line of `haive` that carries the repository the install was made from (HAIVE_REPO).
const MANIFEST_LINE = /^ *--manifest "https:/m;
const MANIFEST_REPO =
  /^( *--manifest "https:\/\/github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?=\/releases\/download\/)/m;
const DEFAULT_REPO = 'martinambrus/haive';

// The text the hashes are taken over, or null for a `haive` whose manifest no installer could have
// written. Only for classification: a backup or rollback keeps the raw bytes.
export function normaliseScript(
  name: LegacyScriptName,
  bytes: Uint8Array,
): { text: string; repo?: string } | null {
  const text = Buffer.from(bytes)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .replaceAll('\r\n', '\n')
    .replace(/\n+$/, '');
  if (name !== 'haive' || !MANIFEST_LINE.test(text)) return { text };
  const repo = MANIFEST_REPO.exec(text)?.[2];
  if (!repo) return null;
  return { text: text.replace(MANIFEST_REPO, `$1${DEFAULT_REPO}`), repo };
}

export function recogniseLegacyScript(
  name: LegacyScriptName,
  bytes: Uint8Array,
): { recognised: boolean; repo?: string } {
  const script = normaliseScript(name, bytes);
  if (!script) return { recognised: false };
  const hash = createHash('sha256').update(script.text).digest('hex');
  if (!LEGACY_SCRIPT_HASHES[name].has(hash)) return { recognised: false };
  return script.repo ? { recognised: true, repo: script.repo } : { recognised: true };
}
