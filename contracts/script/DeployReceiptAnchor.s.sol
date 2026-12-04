// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";

/// Deploys ReceiptAnchor with the gateway's receipt signer as its only publisher (docs/receipts.md).
///   PUBLISHER=0x<address of RECEIPT_SIGNER_KEY> forge script script/DeployReceiptAnchor.s.sol \
///     --rpc-url $BASE_RPC_URL --broadcast --private-key $DEPLOYER_KEY
contract DeployReceiptAnchor is Script {
    function run() external returns (ReceiptAnchor anchor) {
        address publisher = vm.envAddress("PUBLISHER");
        vm.startBroadcast();
        anchor = new ReceiptAnchor(publisher);
        vm.stopBroadcast();
        console.log("ReceiptAnchor", address(anchor), "publisher", publisher);
    }
}
