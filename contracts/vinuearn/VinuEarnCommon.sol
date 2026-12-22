// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import "@openzeppelin/contracts/interfaces/IERC721.sol";

import "./interfaces/IERC20WithDecimals.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

abstract contract VinuEarnCommon is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20WithDecimals;

    // The address of the smart chef factory
    address public SMART_CHEF_FACTORY;

    // Whether a limit is set for users
    bool public hasUserLimit;

    // Whether it is initialized
    bool public isInitialized;

    // Accrued token per share
    uint256 public accTokenPerShare;

    // The timestamp when CAKE mining ends.
    uint256 public bonusEndTime;

    // The timestamp when CAKE mining starts.
    uint256 public bonusStartTime;

    // The timestamp of the last pool update
    uint256 public lastRewardTime;

    // The pool limit (0 if none)
    uint256 public poolLimitPerUser;

    // CAKE tokens created per time.
    uint256 public rewardPerSecond;

    // The precision factor
    uint256 public PRECISION_FACTOR;

    // The reward token
    IERC20WithDecimals public rewardToken;

    // Info of each user that stakes tokens (stakedToken)
    mapping(address => UserInfo) public userInfo;

    struct UserInfo {
        uint256 amount; // How many staked tokens the user has provided
        uint256 rewardDebt; // Reward debt
    }

    /// @notice Emitted when the owner recovers any token accidentally sent to the contract
    ///
    /// @param tokenRecovered Token address
    /// @param amount Amount recovered
    event AdminTokenRecovery(address tokenRecovered, uint256 amount);

    /// @notice Emitted when the owner recovers any NFT accidentally sent to the contract
    ///
    /// @param nftAddress NFT address
    /// @param nftId NFT ID
    event AdminNFTRecovery(address nftAddress, uint256 nftId);

    /// @notice Emitted when new start and end times are set
    ///
    /// @param bonusStartTime New start time
    /// @param bonusEndTime New end time
    event NewStartAndEndTimes(uint256 bonusStartTime, uint256 bonusEndTime);

    /// @notice Emitted when a new reward per second is set
    ///
    /// @param rewardPerSecond Reward per second
    event NewRewardPerSecond(uint256 rewardPerSecond);

    /// @notice Emitted when a new pool limit per user is set
    ///
    /// @param poolLimitPerUser New pool limit per user
    event NewPoolLimit(uint256 poolLimitPerUser);

    /// @notice Emitted when rewards are stopped with the stopReward() function
    ///
    /// @param timestamp Stop time
    event RewardsStop(uint256 timestamp);

    constructor() {
        SMART_CHEF_FACTORY = msg.sender;
    }

    /// @notice Gets the total stake deposited in the contract
    ///
    /// @return Total staked amount
    function getTotalStake() public view virtual returns (uint256);

    function _checkWrongToken(address _tokenAddress) internal virtual;

    function _checkWrongNft(address _nftAddress, uint256 _nftId) internal virtual;

    function _initializeInternal(
        IERC20WithDecimals _rewardToken,
        uint256 _rewardPerSecond,
        uint256 _bonusStartTime,
        uint256 _bonusEndTime,
        uint256 _poolLimitPerUser,
        address _admin
    ) internal {
        require(!isInitialized, "Already initialized");
        require(msg.sender == SMART_CHEF_FACTORY, "Not factory");
        require(_bonusEndTime > _bonusStartTime, "End before start");

        // Make this contract initialized
        isInitialized = true;
        rewardToken = _rewardToken;
        rewardPerSecond = _rewardPerSecond;
        bonusStartTime = _bonusStartTime;
        bonusEndTime = _bonusEndTime;

        if (_poolLimitPerUser > 0) {
            hasUserLimit = true;
            poolLimitPerUser = _poolLimitPerUser;
        }

        uint256 decimalsRewardToken = uint256(rewardToken.decimals());
        require(decimalsRewardToken < 30, "Decimals must be inferior to 30");

        PRECISION_FACTOR = uint256(10**(30 - decimalsRewardToken));

        // Set the lastRewardTime as the bonusStartTime
        lastRewardTime = bonusStartTime;

        // Transfer ownership to the admin address who becomes owner of the contract
        transferOwnership(_admin);
    }

    /// @notice Removes the reward token
    ///
    /// @dev Only callable by owner. Needs to be for emergency
    function emergencyRewardWithdraw(uint256 _amount) external onlyOwner {
        rewardToken.safeTransfer(address(msg.sender), _amount);
    }

    /// @notice Stop rewards
    ///
    /// @dev Only callable by owner
    function stopReward() external onlyOwner {
        require(block.timestamp > bonusStartTime, "Pool has not started");
        bonusEndTime = block.timestamp;
    }

    
    /// @notice Update pool limit per user
    ///
    /// @dev Only callable by owner
    ///
    /// @param _hasUserLimit Whether the limit remains in place
    /// @param _poolLimitPerUser New pool limit per user
    function updatePoolLimitPerUser(bool _hasUserLimit, uint256 _poolLimitPerUser) external onlyOwner {
        require(hasUserLimit, "Must be set");
        if (_hasUserLimit) {
            require(_poolLimitPerUser > poolLimitPerUser, "New limit must be higher");
            poolLimitPerUser = _poolLimitPerUser;
        } else {
            hasUserLimit = _hasUserLimit;
            poolLimitPerUser = 0;
        }
        emit NewPoolLimit(poolLimitPerUser);
    }

    
    /// @notice Update reward per second
    ///
    /// @dev Only callable by the owner
    ///
    /// @param _rewardPerSecond Reward per second
    function updateRewardPerSecond(uint256 _rewardPerSecond) external onlyOwner {
        require(block.timestamp < bonusStartTime, "Pool has started");
        rewardPerSecond = _rewardPerSecond;
        emit NewRewardPerSecond(_rewardPerSecond);
    }

    /// @notice It allows the admin to update start and end times
    ///
    /// @dev This function is only callable by owner
    ///
    /// @param _bonusStartTime New start time
    /// @param _bonusEndTime New end time
    function updateStartAndEndTimes(uint256 _bonusStartTime, uint256 _bonusEndTime) external onlyOwner {
        require(block.timestamp < bonusStartTime, "Pool has started");
        require(_bonusStartTime < _bonusEndTime, "New start time must be lower than new end time");
        require(block.timestamp < _bonusStartTime, "New start time must be higher than current time");

        bonusStartTime = _bonusStartTime;
        bonusEndTime = _bonusEndTime;

        // Set the lastRewardTime as the bonusStartTime
        lastRewardTime = bonusStartTime;

        emit NewStartAndEndTimes(_bonusStartTime, _bonusEndTime);
    }

    
    /// @notice View function to see pending reward on frontend.
    ///
    /// @param _user User address
    ///
    /// @return Pending reward for a given user
    function pendingReward(address _user) external view returns (uint256) {
        UserInfo storage user = userInfo[_user];
        uint256 stakedTokenSupply = getTotalStake();
        if (block.timestamp > lastRewardTime && stakedTokenSupply != 0) {
            uint256 multiplier = _getMultiplier(lastRewardTime, block.timestamp);
            uint256 cakeReward = multiplier * rewardPerSecond;
            uint256 adjustedTokenPerShare = accTokenPerShare +
                (cakeReward * PRECISION_FACTOR / stakedTokenSupply);
            return user.amount * adjustedTokenPerShare / PRECISION_FACTOR - user.rewardDebt;
        } else {
            return user.amount * accTokenPerShare / PRECISION_FACTOR - user.rewardDebt;
        }
    }

    
    /// @notice Update reward variables of the given pool to be up-to-date.
    function _updatePool() internal {
        if (block.timestamp <= lastRewardTime) {
            return;
        }

        uint256 stakedTokenSupply = getTotalStake();

        if (stakedTokenSupply == 0) {
            lastRewardTime = block.timestamp;
            return;
        }

        uint256 multiplier = _getMultiplier(lastRewardTime, block.timestamp);
        uint256 cakeReward = multiplier * rewardPerSecond;
        accTokenPerShare += cakeReward * PRECISION_FACTOR / stakedTokenSupply;
        lastRewardTime = block.timestamp;
    }

    
    /// @notice Return reward multiplier over the given _from to _to time
    ///
    /// @param _from Start timestamp
    /// @param _to End timestamp
    function _getMultiplier(uint256 _from, uint256 _to) internal view returns (uint256) {
        if (_to <= bonusEndTime) {
            return _to - _from;
        } else if (_from >= bonusEndTime) {
            return 0;
        } else {
            return bonusEndTime - _from;
        }
    }

    /// @notice Allows the owner to recover wrong tokens sent to the contract
    ///
    /// @param _tokenAddress Address of the token to withdraw
    /// @param _tokenAmount Number of tokens to withdraw
    ///
    /// @dev This function is only callable by the owner
    function recoverWrongToken(address _tokenAddress, uint256 _tokenAmount) external nonReentrant onlyOwner {
        _checkWrongToken(_tokenAddress);

        IERC20WithDecimals(_tokenAddress).safeTransfer(address(msg.sender), _tokenAmount);

        emit AdminTokenRecovery(_tokenAddress, _tokenAmount);
    }

    /// @notice Allows the owner to recover wrong NFTs sent to the contract
    ///
    /// @param _nftAddress Address of the NFT to withdraw
    /// @param _nftId ID of the NFT to withdraw
    ///
    /// @dev This function is only callable by the owner
    function recoverWrongNft(address _nftAddress, uint256 _nftId) external nonReentrant onlyOwner {
        _checkWrongNft(_nftAddress, _nftId);

        IERC721(_nftAddress).safeTransferFrom(address(this), address(msg.sender), _nftId);

        emit AdminNFTRecovery(_nftAddress, _nftId);
    }
}
