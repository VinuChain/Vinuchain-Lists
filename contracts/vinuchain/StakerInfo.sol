// SPDX-License-Identifier: MIT
pragma solidity ^0.5.0;

// StakerInfo at 0xb914a0b16111BaB228ae6214e6E1FD4a5EaE877C on VinuChain mainnet (207) and
// 0x6b39bcd174DddF5A17d065822BDC43353eB6112A on testnet (206), both 3,001 bytes with the same
// code: validators publish a config URL for their staker ID with updateInfo.
// Source: smart-contract/contracts/StakerInfo.sol and Ownable.sol in
// https://github.com/block42-blockchain-company/fantom-staker-info at commit
// 1b1484130ed3a54752cefeccf1b26623047787eb, under the MIT License below (also in
// LICENSES/MIT-block42.txt; see THIRD_PARTY_NOTICES.md). This file is those two files with
// Ownable inlined in place of its import and this header added. Compiled with solc 0.5.17,
// optimizer off (the version the deployed code's metadata names), the original files give the
// deployed runtime code apart from the trailing metadata hash, which covers the source text
// and paths of the original build; that build's exact paths are not known, so no
// byte-for-byte match is claimed.
//
// MIT License
//
// Copyright (c) 2020 block42 Blockchain Company GmbH
// Copyright (c) 2016-2019 zOS Global Limited (Ownable, from OpenZeppelin Contracts 2.5.1)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * @dev Contract module which provides a basic access control mechanism, where
 * there is an account (an owner) that can be granted exclusive access to
 * specific functions.
 *
 * This module is used through inheritance. It will make available the modifier
 * `onlyOwner`, which can be applied to your functions to restrict their use to
 * the owner.
 */
contract Ownable {
    address private _owner;

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    /**
     * @dev Initializes the contract setting the deployer as the initial owner.
     */
    constructor () internal {
        address msgSender = msg.sender;
        _owner = msgSender;
        emit OwnershipTransferred(address(0), msgSender);
    }

    /**
     * @dev Returns the address of the current owner.
     */
    function owner() public view returns (address) {
        return _owner;
    }

    /**
     * @dev Throws if called by any account other than the owner.
     */
    modifier onlyOwner() {
        require(isOwner(), "Ownable: caller is not the owner");
        _;
    }

    /**
     * @dev Returns true if the caller is the current owner.
     */
    function isOwner() public view returns (bool) {
        return msg.sender == _owner;
    }

    /**
     * @dev Leaves the contract without owner. It will not be possible to call
     * `onlyOwner` functions anymore. Can only be called by the current owner.
     *
     * NOTE: Renouncing ownership will leave the contract without an owner,
     * thereby removing any functionality that is only available to the owner.
     */
    function renounceOwnership() public onlyOwner {
        emit OwnershipTransferred(_owner, address(0));
        _owner = address(0);
    }

    /**
     * @dev Transfers ownership of the contract to a new account (`newOwner`).
     * Can only be called by the current owner.
     */
    function transferOwnership(address newOwner) public onlyOwner {
        _transferOwnership(newOwner);
    }

    /**
     * @dev Transfers ownership of the contract to a new account (`newOwner`).
     */
    function _transferOwnership(address newOwner) internal {
        require(newOwner != address(0), "Ownable: new owner is the zero address");
        emit OwnershipTransferred(_owner, newOwner);
        _owner = newOwner;
    }
}
contract StakersInterface {
  function getStakerID(address addr) external view returns (uint256);
}

contract StakerInfo is Ownable {
  mapping (uint => string) public stakerInfos;

  address internal stakerContractAddress;

  constructor(address _stakerContractAddress) public {
    stakerContractAddress = _stakerContractAddress;
  }

  function updateStakerContractAddress(address _stakerContractAddress) external onlyOwner {
    stakerContractAddress = _stakerContractAddress;
  }

  event InfoUpdated(uint256 stakerID);

  function updateInfo(string calldata _configUrl) external {
    StakersInterface stakersInterface = StakersInterface(stakerContractAddress);

    // Get staker ID from staker contract
    uint256 stakerID = stakersInterface.getStakerID(msg.sender);

    // Check if address belongs to a staker
    require(stakerID != 0, "Address does not belong to a staker!");

    // Update config url
    stakerInfos[stakerID] = _configUrl;

    emit InfoUpdated(stakerID);
  }

  function getInfo(uint256 _stakerID) external view returns (string memory) {
    return stakerInfos[_stakerID];
  }
}
