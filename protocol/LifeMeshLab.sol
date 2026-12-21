// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Capped} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Capped.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/// Local integration exercise. No user claims, clinical identifiers or grant proofs.
contract LifeMeshLab is ERC20Capped, AccessControl {
    bytes32 public constant ISSUER_ROLE = keccak256("ISSUER_ROLE");
    address public immutable treasury;
    mapping(bytes32 => bool) public issued;
    error LocalOnly();
    error BadConfiguration();
    error InvalidBatch();
    error AlreadyIssued();
    event BatchIssued(bytes32 indexed nonce, uint256 amount);

    constructor(address issuer, address reserve, uint256 limit)
        ERC20("LifeMesh Local Test", "tMESH") ERC20Capped(limit)
    {
        if (block.chainid != 31337) revert LocalOnly();
        if (issuer == address(0) || reserve == address(0) || reserve == issuer ||
            msg.sender == issuer || msg.sender == reserve) revert BadConfiguration();
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(ISSUER_ROLE, issuer);
        treasury = reserve;
    }

    function issueBatch(bytes32 nonce, uint256 amount) external onlyRole(ISSUER_ROLE) {
        if (nonce == bytes32(0) || amount == 0) revert InvalidBatch();
        if (issued[nonce]) revert AlreadyIssued();
        issued[nonce] = true;
        _mint(treasury, amount);
        emit BatchIssued(nonce, amount);
    }
}
