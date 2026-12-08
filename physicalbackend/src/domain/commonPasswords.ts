// The built-in list of common passwords refused by passwordPolicy.ts (rule P6), compared after NFC normalisation, ignoring case.
// About 200 entries: widely leaked passwords, keyboard and number runs, and words of this product and place. Most are 10 characters
// or longer, because shorter ones are refused by the length rule anyway. Lowercase only, no duplicates.
// test/domain.passwordPolicy.test.ts pins the number of entries and their SHA-256, so the list cannot change unnoticed.
export const COMMON_PASSWORDS: readonly string[] = Object.freeze([
  // widely leaked
  'password1', 'password12', 'password123', 'password1234', 'password12345', 'passw0rd123', 'p@ssw0rd123', 'p@ssword123',
  'passwordpassword', 'mypassword1', 'mypassword123', 'newpassword1', 'changeme123', 'letmein1234', 'letmein12345',
  'welcome123', 'welcome1234', 'welcome2024', 'welcome2025', 'welcome2026', 'iloveyou12', 'iloveyou123', 'iloveyou1234',
  'trustno1234', 'sunshine123', 'princess123', 'football123', 'baseball123', 'basketball1', 'superman123', 'batman12345',
  'starwars123', 'pokemon1234', 'monkey12345', 'dragon12345', 'master12345', 'shadow12345', 'michael1234', 'jennifer123',
  'computer123', 'internet123', 'whatever123', 'freedom1234', 'secret12345', 'admin12345', 'admin123456', 'administrator1',
  'login123456', 'test1234567', 'testing1234', 'guest123456', 'user1234567', 'default1234', 'summer2024', 'summer2025',
  'winter2024', 'winter2025', 'spring2025', 'autumn2025', 'january2025', 'december2025', 'hello12345', 'hello123456',
  'helloworld1', 'abc1234567', 'abcd123456', 'abcde12345', 'abcdef1234', 'abcdefg123', 'abc12345678', 'aa12345678',
  'a123456789', 'a1234567890', '1a2b3c4d5e', 'a1b2c3d4e5', 'a1b2c3d4e5f6', 'qwerty1234', 'qwerty12345', 'qwerty123456',
  'qwertyuiop1', 'qwertyuiop12', 'qwertyuiop123', 'asdfghjkl1', 'asdfghjkl123', 'zxcvbnm123', 'zxcvbnm1234', 'qazwsx1234',
  'qazwsxedc1', 'qazwsxedc123', '1qaz2wsx3edc', '1q2w3e4r5t', '1q2w3e4r5t6y', 'q1w2e3r4t5', 'q1w2e3r4t5y6', 'zaq12wsx34',
  // number runs
  '1234567890', '12345678910', '123456789a', '0123456789', '0987654321', '1122334455', '1234512345', '1111111111a',
  '1234567890a', '12341234ab', '123123123a', '123321123a', '147258369a', '159753159a', '7777777777a', '0000000000a',
  '2024202420', '2025202520', '1q1q1q1q1q', 'a1a1a1a1a1',
  // this product and the venue
  'bingo12345', 'bingo123456', 'bingobingo1', 'bingobingo12', 'mybingo1234', 'bingogame123', 'bingohall123', 'bingo2025ok',
  'ethiobingo1', 'ethiobingo12', 'ethiobingo123', 'ethiobingo2025', 'physical123', 'physical1234', 'physicalbingo1',
  'operator123', 'operator1234', 'operator12345', 'cashier1234', 'cartela1234', 'cartela12345', 'telebirr123',
  'telebirr1234', 'telebirr12345', 'subscription1', 'payment1234', 'jackpot12345', 'winner12345', 'lucky123456',
  // place and language
  'ethiopia123', 'ethiopia1234', 'ethiopia12345', 'ethiopia2025', 'ethiopian123', 'addisababa1', 'addisababa12',
  'addisababa123', 'addis123456', 'addis2025ab', 'habesha123', 'habesha1234', 'habesha12345', 'amharic1234', 'selam12345',
  'selam123456', 'tenayistilign1', 'ameseginalehu1', 'egziabher123', 'egziabher1234', 'adama123456', 'hawassa1234',
  'bahirdar1234', 'gondar12345', 'mekelle1234', 'diredawa1234', 'jimma123456', 'dessie12345', 'harar123456',
  'abebe123456', 'kebede12345', 'almaz123456', 'tigist12345', 'meron123456', 'dawit123456', 'yonas123456', 'samuel12345',
  'daniel12345', 'solomon1234', 'tewodros123', 'menelik1234', 'abyssinia123', 'lucy1234567', 'coffee12345', 'buna1234567',
  'injera12345', 'birr1234567', 'ethiotel123', 'ethiotelecom1', 'safaricom123', 'mesfin12345', 'getachew123', 'tsehay12345',
]);
