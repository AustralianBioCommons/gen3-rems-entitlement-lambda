"""
REMS Entitlement Sync Lambda

Receives generic entitlement events from the Gen3 Requestor webhook handler
and applies them to Auth0 via the Management API.

Invoked same-account from the Gen3 EKS requestor pod via boto3 (IAM auth).

Payload (sent by Requestor rems_webhook.py):
  {
    "action":      "grant" | "revoke",
    "username":    "google-oauth2|...",   # Auth0 user_id == Gen3 username for OIDC users
    "entitlement": "program1_ausdiab_readonly",
    "resource_id": "/programs/program1/projects/AusDiab",
    "expires_at":  "2027-06-17T04:18:46Z",
    "source":      "rems",
    "event_type":  "application.event/approved"
  }

Auth0 role convention:
  entitlement name == Auth0 role name (1:1 mapping)
  e.g. entitlement "program1_ausdiab_readonly" → Auth0 role "program1_ausdiab_readonly"
  Roles must be pre-created in Auth0 with exactly these names.

Required Secrets Manager secret (auth0SecretName from config):
  {
    "client_id":     "<m2m-client-id>",
    "client_secret": "<m2m-client-secret>",
    "domain":        "acdc-login.test.biocommons.org.au",
    "audience":      "https://acdc-login.test.biocommons.org.au/api/v2/"
  }

The M2M application in Auth0 must be authorized against the Auth0 Management API
with scopes: read:roles, update:users
"""

import json
import logging
import os
import urllib.parse
import urllib.request
import urllib.error

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# In-memory token cache — valid for Lambda execution lifetime (~15 min)
_token_cache: dict = {}


def _get_secret() -> dict:
    """Retrieve Auth0 Management API credentials from Secrets Manager."""
    client = boto3.client("secretsmanager")
    response = client.get_secret_value(SecretId=os.environ["AUTH0_SECRET_NAME"])
    return json.loads(response["SecretString"])


def _get_management_token(secret: dict) -> str:
    """
    Get an Auth0 Management API bearer token via client credentials flow.
    Cached in-memory for the Lambda execution lifetime.
    """
    if _token_cache.get("token"):
        return _token_cache["token"]

    payload = json.dumps({
        "client_id":     secret["client_id"],
        "client_secret": secret["client_secret"],
        "audience":      secret["audience"],
        "grant_type":    "client_credentials",
    }).encode()

    req = urllib.request.Request(
        f"https://{secret['domain']}/oauth/token",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        token = json.loads(resp.read())["access_token"]
        _token_cache["token"] = token
        return token


def _get_role_id(domain: str, token: str, role_name: str, required: bool = True):
    """
    Look up Auth0 role ID by name.
    If required=True (grant), raises ValueError when the role is missing.
    If required=False (revoke), returns None — nothing to remove is a no-op success.
    """
    url = (
        f"https://{domain}/api/v2/roles"
        f"?name_filter={urllib.parse.quote(role_name)}&per_page=10"
    )
    req = urllib.request.Request(
        url, headers={"Authorization": f"Bearer {token}"}, method="GET",
    )
    with urllib.request.urlopen(req) as resp:
        roles = json.loads(resp.read())

    for role in roles:
        if role["name"] == role_name:
            return role["id"]

    if required:
        raise ValueError(
            f"Auth0 role '{role_name}' not found — "
            f"create a role with this exact name in Auth0 tenant '{domain}'"
        )
    logger.info(f"Auth0 role '{role_name}' not found; revoke is a no-op")
    return None


def _assign_role(domain: str, token: str, user_id: str, role_id: str) -> None:
    """Assign an Auth0 role to a user."""
    payload = json.dumps({"roles": [role_id]}).encode()
    req = urllib.request.Request(
        f"https://{domain}/api/v2/users/{urllib.parse.quote(user_id, safe='')}/roles",
        data=payload,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        logger.info(f"Assigned role '{role_id}' to '{user_id}': HTTP {resp.status}")


def _remove_role(domain: str, token: str, user_id: str, role_id: str) -> None:
    """Remove an Auth0 role from a user."""
    payload = json.dumps({"roles": [role_id]}).encode()
    req = urllib.request.Request(
        f"https://{domain}/api/v2/users/{urllib.parse.quote(user_id, safe='')}/roles",
        data=payload,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="DELETE",
    )
    with urllib.request.urlopen(req) as resp:
        logger.info(f"Removed role '{role_id}' from '{user_id}': HTTP {resp.status}")


def handler(event: dict, context) -> dict:
    """Lambda entry point."""
    logger.info(f"Received entitlement event: {json.dumps(event)}")

    action      = event.get("action")
    username    = event.get("username")
    entitlement = event.get("entitlement")
    event_type  = event.get("event_type", "unknown")

    if not all([action, username, entitlement]):
        raise ValueError(
            f"Missing required fields — "
            f"action={action}, username={username}, entitlement={entitlement}"
        )
    if action not in ("grant", "revoke"):
        raise ValueError(f"Unknown action '{action}' — expected grant or revoke")

    secret = _get_secret()
    domain = secret["domain"]
    token  = _get_management_token(secret)

    if action == "grant":
        role_id = _get_role_id(domain, token, entitlement, required=True)
        logger.info(f"Granting Auth0 role '{entitlement}' (id={role_id}) for '{username}'")
        _assign_role(domain, token, username, role_id)
    else:  # revoke
        role_id = _get_role_id(domain, token, entitlement, required=False)
        if role_id is None:
            return {
                "status": "success", "action": action, "username": username,
                "entitlement": entitlement, "role_id": None, "noop": True,
            }
        logger.info(f"Revoking Auth0 role '{entitlement}' (id={role_id}) for '{username}'")
        _remove_role(domain, token, username, role_id)

    return {
        "status": "success", "action": action, "username": username,
        "entitlement": entitlement, "role_id": role_id,
    }
