// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "./VinuEarnCommon.sol";

contract VinuEarnInitializable is VinuEarnCommon {
    using SafeERC20 for IERC20WithDecimals;

    /// @notice Emitted when a user deposits tokens
    ///
    /// @param user Address of the user
    /// @param amount Amount of deposited tokens
    event Deposit(address indexed user, uint256 amount);

    /// @notice Emitted when a user withdraws tokens
    ///
    /// @param user Address of the user
    /// @param amount Amount of withdrawn tokens
    event Withdraw(address indexed user, uint256 amount);

    /// @notice Emitted when a user withdraws tokens without rewards
    ///
    /// @param user Address of the user
    /// @param amount Amount of withdrawn tokens
    event EmergencyWithdraw(address indexed user, uint256 amount);

    // The staked token
    IERC20WithDecimals public stakedToken;

    /// @notice Initialize the contract
    ///
    /// @param _stakedToken Staked token address
    /// @param _rewardToken Reward token address
    /// @param _rewardPerSecond Reward per second (in rewardToken)
    /// @param _bonusStartTime Start time
    /// @param _bonusEndTime End time
    /// @param _poolLimitPerUser Pool limit per user in stakedToken (if any, else 0)
    /// @param _owner Address with ownership
    function initialize(
        IERC20WithDecimals _stakedToken,
        IERC20WithDecimals _rewardToken,
        uint256 _rewardPerSecond,
        uint256 _bonusStartTime,
        uint256 _bonusEndTime,
        uint256 _poolLimitPerUser,
        address _owner
    ) external {
        _initializeInternal(
            _rewardToken,
            _rewardPerSecond,
            _bonusStartTime,
            _bonusEndTime,
            _poolLimitPerUser,
            _owner
        );
        stakedToken = _stakedToken;
    }

    function getTotalStake() public view override returns (uint256) {
        return stakedToken.balanceOf(address(this));
    }

    /// @notice Deposit staked tokens and collect reward tokens (if any)
    ///
    /// @param _amount Amount to withdraw (in stakedToken)
    function deposit(uint256 _amount) external nonReentrant {
        UserInfo storage user = userInfo[msg.sender];

        if (hasUserLimit) {
            require(_amount + user.amount <= poolLimitPerUser, "User amount above limit");
        }

        _updatePool();

        if (user.amount > 0) {
            uint256 pending = user.amount * accTokenPerShare / PRECISION_FACTOR - user.rewardDebt;
            if (pending > 0) {
                rewardToken.safeTransfer(address(msg.sender), pending);
            }
        }

        if (_amount > 0) {
            user.amount += _amount;
            stakedToken.safeTransferFrom(address(msg.sender), address(this), _amount);
        }

        user.rewardDebt = user.amount * accTokenPerShare / PRECISION_FACTOR;

        emit Deposit(msg.sender, _amount);
    }

    /// @notice Withdraw staked tokens and collect reward tokens
    ///
    /// @param _amount Amount to withdraw (in stakedToken)
    ///
    /// @dev Calling withdraw(0) is equivalent to only claiming rewards
    function withdraw(uint256 _amount) external nonReentrant {
        UserInfo storage user = userInfo[msg.sender];
        require(user.amount >= _amount, "Amount to withdraw too high");

        _updatePool();

        uint256 pending = user.amount * accTokenPerShare / PRECISION_FACTOR - user.rewardDebt;

        if (_amount > 0) {
            user.amount -= _amount;
            stakedToken.safeTransfer(address(msg.sender), _amount);
        }

        if (pending > 0) {
            rewardToken.safeTransfer(address(msg.sender), pending);
        }

        user.rewardDebt = user.amount * accTokenPerShare / PRECISION_FACTOR;

        emit Withdraw(msg.sender, _amount);
    }

    /// @notice Withdraw staked tokens without caring about rewards
    ///
    /// @dev Needs to be for emergency. Any pending rewards will be lost
    function emergencyWithdraw() external nonReentrant {
        UserInfo storage user = userInfo[msg.sender];
        uint256 amountToTransfer = user.amount;
        user.amount = 0;
        user.rewardDebt = 0;

        if (amountToTransfer > 0) {
            stakedToken.safeTransfer(address(msg.sender), amountToTransfer);
        }

        emit EmergencyWithdraw(msg.sender, user.amount);
    }

    function _checkWrongToken(address _tokenAddress) internal view override {
        require(_tokenAddress != address(stakedToken), "Cannot be staked token");
        require(_tokenAddress != address(rewardToken), "Cannot be reward token");
    }

    function _checkWrongNft(address _nftAddress, uint256 _nftId) internal view override {
        // Any NFT is a wrong NFT
    }
}