// Type-level contract of the built @vinu/registry package. Compiled with
// `tsc --noEmit` by tests/unit/package.test.js; any line here that stops
// type-checking (or any @ts-expect-error that stops erroring) fails the suite.
import {
  abis,
  feeTiers,
  getFeeTiers,
  getPool as getListedPool,
  getTickSpacing,
  getTokenStatus,
  nativeCurrencyLogos,
  poolInitCodeHashes,
  tokensBySymbol,
  vinuchain,
  vinuswapAddresses,
  vinuswapDeployments,
  vinuswapPools,
  type Address,
  type FeeTier,
  type Generation,
  type TokenStatus,
  type VinuswapGeneration,
  type VinuswapPool,
} from '@vinu/registry';
import { controllerLegacy202406Abi, vinuSwapFactoryAbi } from '@vinu/registry/abis/vinuswap';
import { basePoolAbi } from '@vinu/registry/abis/vinufinance';
import { vinuEarnInitializableAbi } from '@vinu/registry/abis/vinuearn';
import { requireContract, vinuearnContracts } from '@vinu/registry/contracts';
import { externalTokensBySymbol, getExternalToken, tokens } from '@vinu/registry/tokens';

// Addresses keep their literal type.
const factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe' = vinuswapAddresses.factory;
const asAddress: Address = vinuswapDeployments['legacy-2024-06'].router;

// Legacy generations only expose the roles they deployed.
const legacyController: Address = vinuswapDeployments['legacy-2024-06'].controller;
// @ts-expect-error legacy-2024-09 has no controller of its own
vinuswapDeployments['legacy-2024-09'].controller;

// ABIs are const, so function names are a literal union (what viem/wagmi infer from).
type FunctionName<A extends readonly unknown[]> = Extract<A[number], { type: 'function' }> extends { name: infer N }
  ? N
  : never;
const getPool: FunctionName<typeof vinuSwapFactoryAbi> = 'getPool';
const legacyCreate: FunctionName<typeof controllerLegacy202406Abi> = 'createPool';
// @ts-expect-error the 2024-06 Controller has no default tick spacing
const legacyNoDefault: FunctionName<typeof controllerLegacy202406Abi> = 'defaultTickSpacing';
// Its createPool predates sqrtPriceX96: six inputs, not the current seven.
type LegacyCreatePoolInputs = Extract<(typeof controllerLegacy202406Abi)[number], { type: 'function'; name: 'createPool' }>['inputs'];
const legacyCreateArity: LegacyCreatePoolInputs['length'] = 6;
// @ts-expect-error the legacy createPool has no seventh (sqrtPriceX96) input
const legacyCreateArity7: LegacyCreatePoolInputs['length'] = 7;
// @ts-expect-error not a factory function
const notAFunction: FunctionName<typeof vinuSwapFactoryAbi> = 'swapExactTokens';
const sameModule: typeof vinuSwapFactoryAbi = abis.vinuswap.vinuSwapFactoryAbi;
const poolAbiLength: number = basePoolAbi.length;
const stake: FunctionName<typeof vinuEarnInitializableAbi> = 'stakedToken';
// @ts-expect-error VinuEarn pools are not VinuFinance lending pools
const notEarn: FunctionName<typeof vinuEarnInitializableAbi> = 'getPoolInfo';
const earnPool: '0x00257663EB5ed175603a20694bA6086f01e4D103' = vinuearnContracts[0].address;
// requireContract is non-optional: no undefined check needed under strict.
const controllerAddress: Address = requireContract('vinufinance', 'Controller').address;
// deployBlock is optional: a number where recorded, otherwise absent.
const paybackDeployBlock: number | undefined = requireContract('vinuchain', 'QuotaContractV2', { chainId: 207 }).deployBlock;
// @ts-expect-error deployBlock is a number, not a string
const deployBlockAsString: string | undefined = requireContract('vinuchain', 'QuotaContractV2', { chainId: 207 }).deployBlock;

// Chain metadata is a literal, viem-shaped object.
const chainId: 207 = vinuchain.id;
const rpc: 'https://rpc.vinuchain.org' = vinuchain.rpcUrls.default.http[0];
const multicall: Address = vinuchain.contracts.multicall3.address;
const explorerApi: 'https://mainnet.vinuexplorer.org/api' = vinuchain.blockExplorers.default.apiUrl;
const explorerRest: 'https://mainnet.vinuexplorer.org/api/v2' = vinuchain.blockExplorers.default.restApiUrl;
const nativeLogo: string = nativeCurrencyLogos[vinuchain.id];
// @ts-expect-error only the registry's chains have a logo
nativeCurrencyLogos[1];
// @ts-expect-error the logo is not part of viem's nativeCurrency
vinuchain.nativeCurrency.logoURI;

// External-chain tokens keep their literal address; lookups return ExternalToken | undefined.
const bscVc: '0x2Bf83D080d8Bc4715984e75E5b3D149805d11751' = externalTokensBySymbol[56].VC.address;
const bscVinuDecimals: number | undefined = getExternalToken(56, bscVc)?.decimals;

// Tokens, status and fee tiers.
const wvcDecimals: 18 = tokensBySymbol[207].WVC.decimals;
const usdt: '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41' = tokensBySymbol[207].USDT.address;
const status: TokenStatus = getTokenStatus(207, usdt);
const firstFee: 500 = feeTiers[0].fee;
const legacy: Generation = 'legacy-2024-06';
const spacing: number | undefined = getTickSpacing(2500, legacy);
// @ts-expect-error not a known generation
getTickSpacing(2500, 'legacy-1999-01');
const tokenCount: number = tokens.length;
// Every tier records the current spacing (a number, never undefined); legacy ones are optional.
const currentSpacing: number = getFeeTiers()[0].tickSpacing.current;
const firstTier: FeeTier = feeTiers[0];
const legacySpacing: number | undefined = firstTier.tickSpacing['legacy-2024-06'];
// @ts-expect-error a fee tier must record tickSpacing.current
const noCurrent: FeeTier = { fee: 1, label: 'x', tickSpacing: {} };

// Pools: a pool's own generation indexes the per-generation hashes and deployments under strict.
const listedPool: VinuswapPool | undefined = getListedPool(usdt, tokensBySymbol[207].WVC.address, 3000);
const poolHash: `0x${string}` | undefined = listedPool && poolInitCodeHashes[listedPool.generation];
const poolRouter: Address | undefined = listedPool && vinuswapDeployments[listedPool.generation].router;
const firstPool: VinuswapPool = vinuswapPools[0];
const poolGeneration: VinuswapGeneration = firstPool.generation;
const legacyPool: VinuswapPool | undefined = getListedPool(usdt, usdt, 2500, 'legacy-2024-09');
// @ts-expect-error a contract generation that is not a VinuSwap generation
getListedPool(usdt, usdt, 500, 'legacy-2024-04');

export {
  factory, asAddress, legacyController, legacyCreate, legacyNoDefault, legacyCreateArity, legacyCreateArity7, getPool, notAFunction, sameModule, poolAbiLength, stake, notEarn, earnPool, controllerAddress, paybackDeployBlock, deployBlockAsString, chainId, rpc, multicall, explorerApi, explorerRest, nativeLogo, bscVc, bscVinuDecimals,
  wvcDecimals, status, firstFee, spacing, tokenCount, currentSpacing, legacySpacing, noCurrent,
  listedPool, poolHash, poolRouter, poolGeneration, legacyPool,
};
