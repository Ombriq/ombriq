// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {BuyBurnVault, ISwapAdapter} from "../src/BuyBurnVault.sol";
import {MontraBurnAdapter, ILaunchRouter, PoolKey} from "../src/MontraBurnAdapter.sol";

interface IMontraRegistry {
    function get(bytes32 key) external view returns (address);
    function isKnownHook(address hook) external view returns (bool);
}

/// @dev LaunchLens.tokenView returns a 50-word PoolView; its first field is the pool key, which is all we read.
interface IMontraLens {
    function tokenView(address token) external view returns (PoolKey memory key);
}

/// Deploys the Elysium contracts once the platform token has been launched on Montra:
///   1. BuyBurnVault (owned by the deployer for this script only), wired to the platform token
///   2. OtcEscrow (adminless), paying fees into the vault
///   3. MontraBurnAdapter, routing HYPE / KNTQ fees into the token's own Montra pool, queued on the vault
///   4. vault ownership offered to VAULT_OWNER (a Safe, or the FeeTimelock): it must call acceptOwnership(),
///      and applyAdapter() once the 2-day delay has passed.
///
/// Every Montra address is read from Montra's registry, never typed in.
///
/// Usage (Elysium, chain id 99901). The script only builds and signs; Elysium transactions reach the chain
/// through its inbox on HyperEVM, so broadcast with an RPC that accepts them (see DEPLOY.md):
///   PLATFORM_TOKEN=0x... VAULT_OWNER=0x<safe> KEEPER=0x... DISCOUNT_MIN=1000000000000000000000000 \
///   forge script script/Deploy.s.sol --rpc-url elysium --broadcast --private-key $PK
///
/// Optional second hop for the fee asset that is not the token's pair (e.g. KNTQ -> HYPE when the token is
/// HYPE-paired): OTHER_HOP_FEE, OTHER_HOP_TICK_SPACING, OTHER_HOP_HOOKS describe that pool. Without them, fees
/// in that asset wait in the vault until a later adapter (queued behind the vault's 2-day delay) routes them.
contract Deploy is Script {
    IMontraRegistry constant REGISTRY = IMontraRegistry(0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7);
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;

    struct Cfg {
        string name;
        address token;
        address owner;
        address keeper;
        uint256 discountMin;
        address quote;
        ILaunchRouter router;
    }

    function _cfg() internal view returns (Cfg memory c) {
        c.name = vm.envOr("PRODUCT_NAME", string("Ombriq"));
        c.token = vm.envAddress("PLATFORM_TOKEN");
        c.owner = vm.envAddress("VAULT_OWNER"); // a Safe or the FeeTimelock
        c.keeper = vm.envOr("KEEPER", c.owner);
        c.discountMin = vm.envOr("DISCOUNT_MIN", uint256(0));
        c.quote = vm.envOr("QUOTE_TOKEN", KNTQ);
        c.router = ILaunchRouter(REGISTRY.get("router"));
        require(address(c.router) != address(0), "registry: router");
    }

    function run() external returns (BuyBurnVault vault, OtcEscrow esc, MontraBurnAdapter adapter) {
        require(block.chainid == 99901, "Elysium mainnet only");
        Cfg memory c = _cfg();
        (MontraBurnAdapter.Hop[] memory hypeRoute, MontraBurnAdapter.Hop[] memory quoteRoute) = _poolRoutes(c);

        vm.startBroadcast();
        vault = new BuyBurnVault(c.quote, msg.sender, c.keeper);
        vault.setPlatformToken(c.token, c.discountMin);
        esc = new OtcEscrow(c.name, c.quote, address(vault), c.token);
        adapter = new MontraBurnAdapter(c.router, address(vault), c.token, c.quote, hypeRoute, quoteRoute);
        vault.queueAdapter(ISwapAdapter(address(adapter)));
        vault.transferOwnership(c.owner);
        vm.stopBroadcast();

        console.log("BUYBURN_VAULT=%s", address(vault));
        console.log("ESCROW_ADDRESS=%s", address(esc));
        console.log("BURN_ADAPTER=%s", address(adapter));
        console.log("PLATFORM_TOKEN_ADDRESS=%s", c.token);
        console.log("Next: VAULT_OWNER calls vault.acceptOwnership(), then vault.applyAdapter() after 2 days.");
    }

    function _poolRoutes(Cfg memory c)
        internal
        view
        returns (MontraBurnAdapter.Hop[] memory, MontraBurnAdapter.Hop[] memory)
    {
        IMontraLens lens = IMontraLens(REGISTRY.get("lens"));
        require(address(lens) != address(0), "registry: lens");
        PoolKey memory key = lens.tokenView(c.token);
        require(REGISTRY.isKnownHook(key.hooks), "token is not a Montra launch");
        address pair = key.currency0 == c.token ? key.currency1 : key.currency0;
        require(pair == address(0) || pair == c.quote, "token must be paired with HYPE or KNTQ");
        return _routes(key, c.token, pair, c.quote);
    }

    function _routes(PoolKey memory key, address token, address pair, address quote)
        internal
        view
        returns (MontraBurnAdapter.Hop[] memory hypeRoute, MontraBurnAdapter.Hop[] memory quoteRoute)
    {
        MontraBurnAdapter.Hop memory direct = MontraBurnAdapter.Hop({key: key, zeroForOne: key.currency0 == pair});
        uint24 fee = uint24(vm.envOr("OTHER_HOP_FEE", uint256(0)));
        address hooks = vm.envOr("OTHER_HOP_HOOKS", address(0));
        bool twoHop = fee != 0 || hooks != address(0);
        // the other fee asset's pool: KNTQ/HYPE, sorted (HYPE = address(0) is always currency0)
        MontraBurnAdapter.Hop memory first = MontraBurnAdapter.Hop({
            key: PoolKey({
                currency0: address(0),
                currency1: quote,
                fee: fee,
                tickSpacing: int24(vm.envOr("OTHER_HOP_TICK_SPACING", int256(0))),
                hooks: hooks
            }),
            zeroForOne: pair == quote // HYPE in when the token is KNTQ-paired, KNTQ in when it is HYPE-paired
        });

        MontraBurnAdapter.Hop[] memory one = new MontraBurnAdapter.Hop[](1);
        one[0] = direct;
        MontraBurnAdapter.Hop[] memory two = new MontraBurnAdapter.Hop[](twoHop ? 2 : 0);
        if (twoHop) {
            two[0] = first;
            two[1] = direct;
        }
        if (pair == address(0)) {
            hypeRoute = one;
            quoteRoute = two;
        } else {
            quoteRoute = one;
            hypeRoute = two;
        }
        token; // the adapter's constructor checks every route ends at the token
    }
}
