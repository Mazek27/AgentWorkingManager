// sha256 of every protocol text, recorded per protocol version; `scripts/check-consistency.mjs` (`pnpm check`) hashes
// crates/awm-core/protocol/*.txt and the source text of protocol_lines in crates/awm-client/src/text.rs (stored as
// pluginProtocolLines) against the entry of AWM_PROTOCOL_VERSION.
// When a text changes, decide first: does agent behaviour change? Then bump AWM_PROTOCOL_VERSION (and the plugin's
// PROTOCOL_VERSION + minor version) and add a new entry; otherwise just update the hashes of the current entry.
// Old entries are frozen. Keep the `N: { key: 'hex', }` form: the check reads this file as text.
export const FINGERPRINTS = {
  1: {
    claudeMdBlock: 'e1074df87ef256a2a631e7a3df34e46ae7cce95e33b0379765ccafd5866220ba',
    mcpInstructions: '47a5c2b1415fdcdb0e5bc3df3cc0f1eebe5f7bb80c17af564bcb4f2577c0b8be',
    pluginProtocolLines: '050448601685118b1e508691ad0d8f782aa85367cd09a5a51cac581b813706e0',
  },
  2: {
    claudeMdBlock: 'c3bc3bf8c133d28a83684610dad577f01b3c8111df33614048a7a9cc7727e633',
    mcpInstructions: 'e3ee6d81638436c9057a52d1e117162e3bb77fadc9ab86f0ff4c4f907c96e9c6',
    pluginProtocolLines: '3b937c8f97f836e529c67fbbce84cb25b7787ce6ca420bfd0aa30cf98e173473',
  },
  3: {
    claudeMdBlock: '33951e05d44b199d3a77e30a72c432bb6e0b0ab710ef72bfe54213c4a2754d16',
    mcpInstructions: '9a58a02217164fa235478c063236b0180ad8122abb9951414f20496e65798120',
    pluginProtocolLines: '4823d7353f1c634fb83c476792130132b1f081f28f9ccc6fac9cf998e4278224',
  },
  4: {
    claudeMdBlock: '8842483ba247519a7b5f1c46e4cbb23cd2f9a4aa88bbbea4147acc78cb1832d2',
    mcpInstructions: 'e3664ca534723eb6ebcd61a2c90e0dca08f5482d666c280f8703dd222faec3cf',
    pluginProtocolLines: '4c9543e75638b6672c6383088dce5d31cf940f5ee1931b7709073bae244507df',
  },
  5: {
    claudeMdBlock: '0b35a48d3b867996274ac72fa5ad095b1cbaa55bf127deb9e4bfe5bf4c85d6fe',
    mcpInstructions: 'bf90aaf09eca6625b2990a31d7505e1c46cdf8dbd56f99d1f3287346e53c69af',
    pluginProtocolLines: '5e3e5e2ea2f58b390f6b5e4d26c3fc4cfb493462421c94e3bc03bdffb46476e2',
  },
  6: {
    claudeMdBlock: '32fac3c8a9051081b69e5dbd0daa49de32ce1abfd999c2541f7083acda37a436',
    mcpInstructions: '83d8810c50ca1a50e4480000055ebfd8209838ed03f1f1c239496e52239efc05',
    pluginProtocolLines: '028eae796d85f2eac02182eb80cfb770eda5e4b1a0a1059c598c164d22b7c8d5',
  },
  7: {
    claudeMdBlock: '82182af264e8e35067478700f0e2e68acbb8e7e05eb0a0c68be6010b5ca03c1c',
    mcpInstructions: '7e36fa574413c0b0e7a6909208277e87a4f42a4fbb15638d3f32683b8968b22e',
    pluginProtocolLines: '44cb1134d617c91be5716c13363ab1be032d9bbb6e853e815f74b78c3690587a',
  },
  8: {
    claudeMdBlock: '935a33f6eb6632241de7da09e7d41cd68093b100171de4a2bf87aa4feed446c4',
    mcpInstructions: 'e6def073577bd0069a56eea53196013fcfee4cdefb4b4b78c8ffbb1517aa0302',
    pluginProtocolLines: '6a0e292da78ffbb1012d6586883fd28b6eac374afd6cad5ee6f314346c6321c3',
  },
  9: {
    claudeMdBlock: '7208c5c043925cb42bcb5bbeb22e458f62d9713c5ad471ce7c0a700c99e56efc',
    mcpInstructions: '2c6b76d4439938d3dd32d83232932da5ddd2aa0be23fa1c8daa0aeadcde6bcf0',
    pluginProtocolLines: '98e27a511aa49aab40ebf647611f9096bbea277d75d2aa66fe1a5e15796d2751',
  },
  10: {
    claudeMdBlock: '873b6848dd55e618ad8e06518b558c9912a4ded6a349998b0a932dfa004303cc',
    mcpInstructions: 'a79d91b66349fce096585a7fd91a4f0cd8334ebd3e30f873e687ed03d6e1ad78',
    pluginProtocolLines: '229ab3a040d57deb9cfdd5c02b36dc945217ebeeef88b653ddd05096d032e505',
  },
  11: {
    claudeMdBlock: 'a04577ac00d0a9b65bb6cb12432d66a546432e2ce6713c394980169b92fbe896',
    mcpInstructions: '695c374f66eeef9d5992760f61efb8f3f8b2f15dd54cd37bcd0fc44363fb2e20',
    pluginProtocolLines: 'd5115a7fb3a35d5c602fe427c94fb8788a168b3ea3c27384dc83de4ab6f282a2',
  },
  12: {
    claudeMdBlock: '56349dfb6cbd81065f085c7ffe1658b2045a6a07b5c9032ed439a2f4ab423413',
    mcpInstructions: 'dceb8693de211ee5250c27e2f465dbe143980c9ee0bf6d14a950f64d0cea6ab9',
    pluginProtocolLines: '9176937d60dcd81c5369e23e40f66a66a6a3c407474fef7d94c3d2d25562a5b1',
  },
  13: {
    claudeMdBlock: 'aba22082cf2d9d53a408a97c6b40c17ad587cfbaeb1de8fbdb0c188571de85e9',
    mcpInstructions: 'd13ab8f764e152ee59d7c10ae9175393725a11655253b0c42ab8e73634ea5c55',
    pluginProtocolLines: 'c36abf1007b6884478eaea04415a31a95d73203311779c770ee4c98f1c3a3a62',
  },
  14: {
    claudeMdBlock: 'e02ea6c2f357c7c101cf62f5d40197d4e2908050d7e17c83fa4a2a6c8c9d9830',
    mcpInstructions: '6fbd956ae4ee7dadc79e1ad8bd410126e29ff8d14d248264713b9880b7798ae8',
    pluginProtocolLines: 'e02825e4db8990758d06e041fb60897ce37e263f352bc6002e16cca0d089c2f1',
  },
  15: {
    claudeMdBlock: '762febdd670eed432e65e7b8ddcb37e9dcc0d68c15f15630931842fd416f4e48',
    mcpInstructions: '7bf12f4c7eb0fe13107c487c142e43877a5a16c16e02c93b70d2d4bcfa6b1b01',
    pluginProtocolLines: 'fa9640b2321eb1385834ea3848d16cbb3a7b96a811d229f79442fbe1f82a044f',
  },
  19: {
    claudeMdBlock: '969de413bfb99b5127e2d6e60e446e05bf2131f68d1c3bf8a318117b4da7555c',
    mcpInstructions: '03055aeb71adab13fdefb7f1ad7801e8c08f01df0cfca1ef8828b7385cbfc689',
    pluginProtocolLines: '8d90622453759b9444093f02fb1583e373f21407287993809b9d2daec3345f6b',
  },
  20: {
    claudeMdBlock: 'c366ff5015e87b25532caa3bca416250e24fea20cbc375ad30b26e581bf24e80',
    mcpInstructions: 'a0c6e845014081e796d90d3dc7575ee9c5da7d2c8b235af73d6c5c47fcee4b35',
    pluginProtocolLines: 'c21ff69e5bc8a524380ad865b65b672b7753d57b6da25f1d9ede7cb0bdf01c12',
  },
  21: {
    claudeMdBlock: 'dd81e0977b56abe00c171e83d5ea085d4d28af7bbe922bd568beb45b5c3d8ef4',
    mcpInstructions: '79dcd0f1a1819bc1f5478224d44b9e40803a622da884c7dbe98b89ca3d948a9f',
    pluginProtocolLines: 'bb39ffdcdbc4e1a4413997367bb03b97acb7da6d993f20658d1bcdc4d6a76d1c',
  },
  22: {
    claudeMdBlock: 'c9c51fe4975dccc326b76ff15fd047210efc0e0a5066b2095cb412d466ca9dc3',
    mcpInstructions: 'e891e0688257fd53791bf725ac6bfc752d727d6ad5859b310b277f8f7a58c61e',
    pluginProtocolLines: '327293ea951e07fec3af944bff955e9a14a420440bdc7f0f100c8c3e803efba4',
  },
  23: {
    claudeMdBlock: '24c2e21c584e3800f95f8b05f9ef32d553a25c90796805295e4cb648739a75f7',
    mcpInstructions: '9fae8dc0a7f70d1d535b8c6ef16c4e50728eae30a44d4f318aea255157693d03',
    pluginProtocolLines: 'b0b26373385a6b7028f3bb81150da4274ee9f54fbbc413af309bf96ec002480e',
  },
  24: {
    claudeMdBlock: '351e24ea637ed5073f2aaa8a94c48e6e17dfc2d871985990f0296df16083f025',
    mcpInstructions: 'a76003bef31d9dea010d39f87d50144084c8961f56ceaf99d13faa931ca871a1',
    pluginProtocolLines: '6a22be9917be5a74940a64323dd9edf900797c03f961cdc1f336eec897ef8760',
  },
  25: {
    claudeMdBlock: 'a25a73cc8a3093a2b1dde6cffae73e4bc8c4eada2b818c73ce75240e8522e490',
    mcpInstructions: '8f1690acd06256ec01488ae898e7581105ce3800d55d6c913826004a3675df99',
    pluginProtocolLines: '848ac837fb6bf6b2232575da284a1a122907ab9a4624f955719820cb628320aa',
  },
  26: {
    claudeMdBlock: '5780be4fb09ce2643c4b9fcb13787347f1f4d50a4714fa4bc964c8b9afd79b67',
    mcpInstructions: 'a4a0f805ded1c440674aa7cd4c7384dfebbe49302e1a051297c302c74ae08b80',
    pluginProtocolLines: '842321c142b2ebb1f0b1b741fabc7d1e60112c0333037b2c6542af36b0487b1b',
  },
  27: {
    claudeMdBlock: 'ba2a162ac849edafa1486b7b9f7a7039bbbc9c72758e55d06060593e42686a23',
    mcpInstructions: '5095ecb84fb5417aeb99a4a3f624b91d9ce44966bac0c7096fa2ddcd1f59bf4b',
    pluginProtocolLines: 'd47f323d3bcee7084be973b9d995b789cc9d3d449d92de6a7ad19165ed7aebb0',
  },
  28: {
    claudeMdBlock: '2297ab8f0996554f22708509fc401af84fa058310e65839c76d79590f20d88e4',
    mcpInstructions: '973b92d3539f5eeb1fd2d3d14277d613c4e48f78cd59e8477336529b4dfedd7e',
    pluginProtocolLines: '1cb6d0ef1a761f027a85e25224360e93623351f3ac40b751cbf277bec221d9f9',
  },
  29: {
    claudeMdBlock: '1fe9dc037d2ad2730cb96719dbba5d81c995885de9960d127467f729dd5a6d64',
    mcpInstructions: 'aa7ff521e6fd818517a0964af7ee8f291948bd73ca6a31b3213f9357cf37ebf5',
    pluginProtocolLines: 'eb5f172541479d117399f0210defaee47dc9ab7addbf3a8c89071a3d50b99008',
  },
  30: {
    claudeMdBlock: '6de80a8022b83dc65bf04424cdc6f3ea60182f2a9fbad36cf3086b49d406e861',
    mcpInstructions: 'e42abf3133b7f19319add7bb4aeed60343bdf9889576b5252460914a03fd3199',
    pluginProtocolLines: '1f7164329e3960fe50a10f29063b0bb4aae223837bc08384ca668547b0472c73',
  },
  31: {
    claudeMdBlock: 'ef1e8e0aba63e6a372a18186268bdaf741c9fd80d2e6ed9faade915d3b693af1',
    mcpInstructions: 'c7289aeb13b6825e156467155da5589355ee3d480ef2000f47d923cb47d0351e',
    pluginProtocolLines: 'e78d037efe6d44bee9a03281550f2eea5fd18903edcc8734f985f8482cccfffc',
  },
  32: {
    claudeMdBlock: '64bea3b83d015cba904524ac32c3f2266be1477e8ecc901992a4e0481453dc44',
    mcpInstructions: '08a44a7c1c8b7ba831bf919529c93bfd216c931acdf1270ceb10039ad4017b1c',
    pluginProtocolLines: '82183f37abbece00d48293a2d3fb170b2a230654f92f51dccb0b85bb35a557e4',
  },
  33: {
    claudeMdBlock: '1cbcef8c42ae96b8061c6640fe0472d2e49a7a2c9796e95d3de7219dcc076d92',
    mcpInstructions: '26e272f61782b301ec77b25abbca628ff6b0e88fcaf40fd5a0d675569455f49a',
    pluginProtocolLines: 'bf4ba9977bc5a09df2e5f32dbc297d6026ebb3ed3b3d3ad387a12c9662254723',
  },
  34: {
    claudeMdBlock: 'c850e59dae520df3e5a546e5cfe72e601198dd31ff91aefb6f1a1ac1db04fb0c',
    mcpInstructions: '98980eaabb6f24d7aa2a5121b63b81fb62d0cc2499208a731907ed8ecf9c3c4e',
    pluginProtocolLines: '325df7d1635ab0eebfb6c071958258b428757b618ec7466e623b52f8ccac41cb',
  },
  35: {
    claudeMdBlock: 'fcdfa2710663817dca50e0d6cdf4c1a414e46292c2b07111d87c0a14e978a2d9',
    mcpInstructions: '132e065ddecc5c0bb50a2efb671ee5f4a09e336b9b898be87517a4d2c689b33c',
    pluginProtocolLines: '8ff558fd1de74dd404df6915106fa09bd24999f1a350d69279d32298a6808279',
  },
  36: {
    claudeMdBlock: '31ccbab452cdfac7d1755f3b900d083719c41df8a66c7ca94726cd79b193116e',
    mcpInstructions: 'a44969e7de2aa70e77aa33d4ebe7a848fb36781263d91db2f3285a65d78a8116',
    pluginProtocolLines: '992d8b7b22c4621e84e9b95291983496bf1d5b76cb8ea52fdb5a90af66dab2bb',
  },
  37: {
    claudeMdBlock: '8def055b79d0f3c0fc21c2227c543fc19559ff16dd65b87c35aed65d99b6bbcd',
    mcpInstructions: 'ba68537c74d539b2f32079cdaed000eeb0cf493133c34b384f1340c895e596fa',
    pluginProtocolLines: 'c27baf4c4d8c1fda04fcb2878c084cd7ee2d56f2e31f9c12f445973648ec2d20',
  },
  38: {
    claudeMdBlock: 'a4bb0a46a777e1f127a06cefeee4dbff6339b80596d4a6ebe59c5335d8a5e60e',
    mcpInstructions: 'f1710f1f97b7345e2da0f7943b1dfe0c4ec7ba3088860356ad614090ae8b7531',
    pluginProtocolLines: 'b592c7b8bc65c7f7b65174e67f1c66c83cd1917fbbad0c7fddbc61c05aefbdd0',
  },
  39: {
    claudeMdBlock: 'dc239ac512002082dc633fe6e0bc937b11cc135970fb512e9f8df52cd01163da',
    mcpInstructions: '32b7eb93f3c32800a78fba053165511ec5f9bd4981dfc8c4e4b727d5430871e1',
    pluginProtocolLines: '85624f709976460c67a329adb19c555a9df16c7b983fbdd72052fc599a15de03',
  },
  40: {
    claudeMdBlock: '682c2b6ddae0379612e8900abf7976141844affa913ab86467a965c13a9d2458',
    mcpInstructions: 'e409122f4f42047ebb4772998f12ba522fabff8e167c2da56ed3e33b9da3bbf0',
    pluginProtocolLines: '1ab107eabee3cfd1a7b7f5c02f0c9c9f0723d516ae964bcaf041bd00628ea775',
  },
  41: {
    claudeMdBlock: '4acd276bd27ad7a5c6312c9a697487874426c961cf48a38176af8021638dbed3',
    mcpInstructions: '4cc1cbf8c5548866efd73f5156f8a622c7e82a194bc0a05053a1c7859c68b30a',
    mcpGuide: '06d4340440c8c8215d5a809aeea16e59e058aa5f9477b0c2d19a8dc04e0a3c4f',
    pluginProtocolLines: 'f7b035f373d9c824a7b5b0f9a62301d8e4f2cf4b466aa3f4a459f22f6e42a87b',
  },
  42: {
    claudeMdBlock: 'bd78f90413a7839d11dab6bdf4bd8724c010a6d44d8d04eab1e8eb07a5ad4e6c',
    mcpInstructions: '5c3e2f776b965992bb0eb3dc0a17d06f91c9e242793bdcfee64f5ebe80a43623',
    mcpGuide: 'b78efe4b7d6f594eb953fdcb8958df60003bb26785eb6b82406ac5b0d0ab4c10',
    pluginProtocolLines: '2d4d5342c8e33ea99f119dc7e282c9fe95a82cea1283b591e213bd76ce9692cc',
  },
  43: {
    claudeMdBlock: 'b355d88cfa610ea15699844fe94853a6fc4508e3ea6b106121b34070e713208c',
    mcpInstructions: 'adfd54c1687d5b1c92c2adf49940aca5affe15fa96b42c2fb87948098e0feb52',
    mcpGuide: '2ed6d6d6217ae984a3690afd12ddb4dde72c2c68729bae1b692ee7bf2d2a4d02',
    pluginProtocolLines: '9dca216f4b93057ca967076d5a3040b7cbfb0822761b7612911f8d62d75957a3',
  },
  44: {
    claudeMdBlock: '3e7302176e9c94b43e12192b0c7167352dca4dec90662679581c6117dceb1d6b',
    mcpInstructions: 'e01847562b77e374ca6868ff6613f5c2e77f5856438243cc34acf418cd2eddb0',
    mcpGuide: '56751a0711a6f91873e3b30fbc523ef39053e6f9b515e27b09b2f6d2c68a4858',
    pluginProtocolLines: '5d7a293f5a752121f3e951bbb9209c5ae3cea52a4370d0683d4dfc52bb74ac4c',
  },
  45: {
    claudeMdBlock: '2d11c7396f4820814bf9000172d95d14c94e2039254194ca0106a3d36ebb7829',
    mcpInstructions: '25cc97d9c16cf5627a863a3e255eb25d4b3f59ab995729c148baed4b45fb503e',
    mcpGuide: '4aa6cfe6d972af4f0a7c6308d86a84592bf4e2e0fbadaec5383c83c2d95767e9',
    pluginProtocolLines: 'f68f14a3768af5098fd788b44250edbc6c38dfc9c29c43b13a3a65d17c9a87a4',
  },
  46: {
    claudeMdBlock: '278296ba9c3a9221ef52a768fdd872cb1e7252e7c991364d4de0ac72476c7531',
    mcpInstructions: '9334e51d7143c59819d81e3c73dc613e7e06ea3a5ccf0a19fb2d19aed34366fa',
    mcpGuide: '22edd9092f2159c5d1e0b4aa22a562155eae05e94302bc81acfe9e922c4af2c7',
    pluginProtocolLines: '881f4f50f762b2b9eabf7a1369514fb997a1c78bd560c56e83e72bf27f3eb426',
  },
  47: {
    claudeMdBlock: 'c9425d9ad0e2e9b261bd88967e831400782f0e262ee1698b9e3d9088b195f30d',
    mcpInstructions: '149dada604e63ab74eb93f40033c8fa3c4dd77c84909cb1254afac5ee10dab8c',
    mcpGuide: 'e1502b0be6a7a2bab6ebc81981ff2c5a82568bce4eb81f7988c6e3fc72871dc5',
    pluginProtocolLines: 'c6c01e1239d19e84147210bb74ef3ad2d431df967a239322166cf2c3f309f196',
  },
  48: {
    claudeMdBlock: 'be936dd6d86df0fbeeac8d8ab9a5c6bfb9b3952b4632323491d03ea1aadb73ee',
    mcpInstructions: '94b9aac04f59382f4a013948d24a6026bf4f7d5b23fa73f6789dd8f5681c1d54',
    mcpGuide: '845e25946e9fd29b83f4cbccd193dab243662a213d0af4b044e2f348517fe679',
    pluginProtocolLines: '79f80e0047ecbff3ada7253643ab63696832934b23248a4ab0115e87cd2b1873',
  },
  49: {
    claudeMdBlock: '3c24b6df62464fe27ec481a3e850b52bd80072d0b3595184772aac014dbe6db5',
    mcpInstructions: 'be6641ff4d9defc64c32b802cc8405d661bc4d17885a48b1c5ab3c2ecdeb0929',
    mcpGuide: '4a518ae74c9ad6991b2d82b8c7dabe7456c198fece2707cde3408ac5693f9ddc',
    pluginProtocolLines: 'e2f33afb7e545daf9eac7b6248af80d8deecbb6be206a5ecda3d8dd8fc00b00b',
  },
  50: {
    claudeMdBlock: '6b9e59c3576a746f6cf5767d6ae663a937c941e7712a462eae5c82554b38343c',
    mcpInstructions: '2cc009debef19b14badf0b059f83443df281158dd28bc97c445671d0b9be0ccf',
    mcpGuide: '867736820c9348fc23e69f735f1af7039150a520a9f12d9558b4a4e08e18ff31',
    pluginProtocolLines: '5c9f26823ddc33139939e88f134098011155182de321266a131fd9b112931bfb',
  },
  51: {
    claudeMdBlock: '3f2217787a70cd372ef1319b725ed04524db97230ee315b65efb2fd5b67e84b4',
    mcpInstructions: '983018305d5fdcd020ecd0ae95cfb532096182a1d9b7a26c884591faa6141636',
    mcpGuide: '933a343306bb0b6fad3136f6b491ce4cf130848c03fe8e2127c13da97df8ec1a',
    pluginProtocolLines: 'cfd0048efc04270acda6331dba3b5eedb2a0703b3060799e79504e164b4015ff',
  },
  52: {
    claudeMdBlock: 'd9e73baf82479676f09d723391ad9a6c94d1c0abb9d2d13f898834e9cf0c6c57',
    mcpInstructions: '70685f8b343c93bfa03cd0e8464520ef88ca0562fb05b34fa44674befd50ff14',
    mcpGuide: '3321ad3ee6e219f0d68575e2e2cc2d24d602462c665cdcd2c81ada4257236e3d',
    pluginProtocolLines: '9d9621eee7df419a7c4d3c2829918271bd1d4c99cba79da08edbe1b9a8741e78',
  },
  53: {
    claudeMdBlock: '95f06de5885ddcbbbd29eca8039dec98dfd65fcb72d2b14a58711d7329b7ed7a',
    mcpInstructions: '18afd103a9e10b41e41a2aaac8020b4ec9ce8bbbb27977ccfcdf455220b23703',
    mcpGuide: '87cc92bbd0df9b7189feb540994e6c37fa2363b60b288249381b56b801b39243',
    pluginProtocolLines: '0bfc245d3bb41121de359a7aaa6bedf1582685023d14fa0b4ff213b97f63a4b9',
  },
  54: {
    claudeMdBlock: '48cba7fbbfb2eafd0c2c434737100da82392c9fab8aa3873968c7c23659f2ce1',
    mcpInstructions: 'aa9627263276bba4d87d4d61ec023c44a4db7578a48a68740466da50acc17160',
    mcpGuide: 'd573ad305f67bdc6ec3c69a2a237a301554dbde7ab95ca7f911e23622b7a3134',
    pluginProtocolLines: 'd1e4dd951181d47c79a31777489bb6a3d50f3f77191a93cfb22a11a4b7cdf827',
  },
  55: {
    claudeMdBlock: '8fa95668d9a8d572a8c107417eb7d6b4ca24956d7ff6501aefc801aba981df31',
    mcpInstructions: '63fb4fc261c829e2058209055af235716b8477f9a65a90e8fa7ababb0dd7ed6c',
    mcpGuide: '0dd7100df70ace7e221a69ed76675331525f0d3cba80f9ce1c80d87a20b8143f',
    pluginProtocolLines: 'a1c698fbd11a115e7ce1c498cf51dca27e2caeb4bfeaf0ef43dcf06893933827',
  },
  56: {
    claudeMdBlock: '8dba16997228f6907edacc8aa9a707459d96eb64f73fa5dd9e711c2e9628149c',
    mcpInstructions: '60f4071eb14bd3a947c276ca08c48650300329e011b8b0d05d82a45f9cedcf88',
    mcpGuide: '0cc662e956a67acc9383167e6118103fdcd67abe4e415c515708225d5e4ee85d',
    pluginProtocolLines: '819485e8f2164dd52c9b6d74452f2295d8a502b41c828170b3782f4096926c3a',
  },
  57: {
    claudeMdBlock: '1040f249dd3a4573c765319d771fa650d51a08f984f356d7c4ba3bb4bf6ff472',
    mcpInstructions: '9ccfc60c3bbbdbc2dad26dfa866fb831466791b9c6aa16c191cb9745577f1d62',
    mcpGuide: 'e02852779a9b494520b9d7619e6e12c4d817f00f515e3619a8d399408e2d86f2',
    pluginProtocolLines: '0c91a094f8550181d92692e826feeb612a383f30b91f77b395c934bc6245c879',
  },
  58: {
    claudeMdBlock: '773f45fd5755c566febe4925506d9e4a26556b78b1c75b73fdd81aaad3845ee9',
    mcpInstructions: '5a6de5d60e60646e7e8cdfcc7835badfa1c9db592d9ea933ae1eca2ed9f317ee',
    mcpGuide: '1eff58bcd9721cd9c1aea0143d62d545f67ecd0dda9d0da58e8abc121d9ceeb5',
    pluginProtocolLines: '60af8092dd8177dc02a9af521ee2b7fd3e74775ce98b3b40031856253a317cd3',
  },
  59: {
    claudeMdBlock: '41e8f6b65c5a9169088d6f15a22d3b9d77225790a50188c1f7754b5662b7885c',
    mcpInstructions: '1d2996c690b1ed082335206bd8eb50be25eec070f3a81ccc4e5709cc0837cc4c',
    mcpGuide: '4fb123133df3a3cb82e7585f8f0f9088e500e8459aa33f5170044701f179a96b',
    pluginProtocolLines: '6d4a7b3f362a60188b6fb1e281c50dad0ee5f45bc6158ec9b154e84934a6673c',
  },
  60: {
    claudeMdBlock: 'e0c0f4ffadf62836c04250ba74756695ffa47bffeca94d442c825987a1a5a2f8',
    mcpInstructions: 'b025d976620b154b4216c0b2d46585d359afecb9116939972fccc62e8751a98f',
    mcpGuide: '9271c7174afd7b01550c39abd9a3b99864ee4a15fa27ee80bccae3d026eac743',
    pluginProtocolLines: 'd211e15b8bbab0c1fcc2f3ce358e9574c05c3127ac656b2cfcef0e02918392ad',
  },
  61: {
    claudeMdBlock: 'df8cde0875aa8a79091b4d4c3b884ca3ad93496c134c3b70b78a41d7d1223bd6',
    mcpInstructions: 'fdde448736a81ac5872ce4df8481c5c509a85c162822a076ab2bbf3b678efb02',
    mcpGuide: '5bff4d6eb6c46ca1f11548849223d47513bac31a30fd94360edf352b8163b987',
    pluginProtocolLines: 'fe2e8a601d4c2d7a4849a4b8d7f1db3e7256578b7f52e58d8cce849769c1e635',
  },
};
