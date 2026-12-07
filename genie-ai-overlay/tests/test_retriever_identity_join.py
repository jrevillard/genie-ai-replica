"""#2412 (ADR-017 D12) — the retriever's CAP-1 identity join rides the
okf-server batch endpoint (POST /api/okf/concepts/resolve-repos) with the
deployment service credential. The raw okf_concepts_meta AQL read is DELETED:
okf-server is the only reader of its control plane (the repo-wide ratchet —
pinned here by the source-grep test). The join's graceful-degradation
contract is preserved byte-for-byte: an endpoint failure leaves the chunk
metadata untouched (the call-site try is the SAME one the raw AQL read sat
behind), and an unconfigured deployment (no OKF_IDENTITY_JOIN_URL) skips the
enrichment with ONE warn instead of failing legs."""

from unittest.mock import MagicMock, patch

import pytest


class TestIdentityJoinConfig:
    def test_unconfigured_deployment_skips_enrichment_with_one_warn(self, monkeypatch):
        """No OKF_IDENTITY_JOIN_URL → {} + ONE process-level warn (a config
        state, not a transient failure — the leg never breaks)."""
        import retriever.genieai_retriever_arangodb as mod

        for name in (
            "OKF_IDENTITY_JOIN_URL",
            "OKF_IDENTITY_CLIENT_ID",
            "OKF_IDENTITY_CLIENT_SECRET",
            "OKF_KEYCLOAK_TOKEN_URL",
        ):
            monkeypatch.delenv(name, raising=False)
        with (
            patch.object(mod, "_identity_join_post") as post,
            patch.object(mod, "_service_token") as tok,
            patch.object(mod, "logger") as mlog,
        ):
            mod._IDENTITY_JOIN_WARNED = False
            out = mod._resolve_identity_join("OKF_r_v1", {"k1": "c1", "k2": None})
            assert out == {}
            assert mlog.warning.called
            # ONE warn per process: the second unconfigured call is silent.
            out2 = mod._resolve_identity_join("OKF_r_v1", {"k1": "c1"})
            assert out2 == {}
            assert mlog.warning.call_count == 1
        post.assert_not_called()
        tok.assert_not_called()

    def test_configuration_constants_read_the_env(self, monkeypatch):
        import retriever.genieai_retriever_arangodb as mod

        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3000/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/realms/genie/protocol/openid-connect/token")
        assert mod._identity_join_config() == (
            "http://okf-server:3000/api/okf/concepts/resolve-repos",
            "okf-identity-join",
            "s3cret",
            "https://kc/realms/genie/protocol/openid-connect/token",
        )


class TestIdentityJoinRequest:
    def test_posts_deduped_pairs_and_maps_rows_back_to_chunk_keys(self, monkeypatch):
        import retriever.genieai_retriever_arangodb as mod

        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3000/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        file_id_by_key = {"k1": "c1", "k2": "c1", "k3": "c2", "k4": None}
        with (
            patch.object(mod, "_service_token", return_value="svc-token"),
            patch.object(mod, "_identity_join_post") as post,
        ):
            post.return_value = {
                "results": [
                    {
                        "graph_name": "OKF_r_v1",
                        "concept_id": "c1",
                        "resolved": True,
                        "repo_id": "r-open",
                        "bundle_version": 3,
                    },
                    {"graph_name": "OKF_r_v1", "concept_id": "c2", "resolved": False},
                ]
            }
            out = mod._resolve_identity_join("OKF_r_v1", file_id_by_key)
        # ONE POST, TWO unique pairs (c1 deduped across k1/k2; k4 has no fid).
        post.assert_called_once()
        args, kwargs = post.call_args
        assert args[0] == "http://okf-server:3000/api/okf/concepts/resolve-repos"
        assert args[1] == "svc-token"
        assert args[2]["pairs"] == [
            {"graph_name": "OKF_r_v1", "concept_id": "c1"},
            {"graph_name": "OKF_r_v1", "concept_id": "c2"},
        ]
        # The map keys CHUNK KEYS to identity rows (the write-back contract).
        assert out == {
            "k1": {"repo_id": "r-open", "bundle_version": 3},
            "k2": {"repo_id": "r-open", "bundle_version": 3},
        }
        assert "k3" not in out  # unresolved pair contributes no row
        assert "k4" not in out  # no file id, no pair

    def test_slices_at_the_endpoint_cap_500(self, monkeypatch):
        import retriever.genieai_retriever_arangodb as mod

        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3000/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "c")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        file_id_by_key = {f"k{i}": f"c{i}" for i in range(700)}
        with (
            patch.object(mod, "_service_token", return_value="t"),
            patch.object(mod, "_identity_join_post") as post,
        ):
            post.return_value = {"results": []}
            out = mod._resolve_identity_join("OKF_r_v1", file_id_by_key)
        assert out == {}
        assert post.call_count == 2
        sizes = [len(c.args[2]["pairs"]) for c in post.call_args_list]
        assert sizes == [500, 200]

    def test_endpoint_failure_propagates_into_the_call_site_try(self, monkeypatch):
        """The join raises on endpoint failure — the call-site try (the SAME
        one the raw AQL read sat behind) degrades to untouched metadata."""
        import retriever.genieai_retriever_arangodb as mod

        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3000/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "c")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        with (
            patch.object(mod, "_service_token", return_value="t"),
            patch.object(mod, "_identity_join_post", side_effect=RuntimeError("okf-server down")),
            pytest.raises(RuntimeError),
        ):
            mod._resolve_identity_join("OKF_r_v1", {"k1": "c1"})


class TestIdentityWriteBack:
    def test_write_back_matches_the_raw_join_shape(self):
        """repo_id/bundle_version land in chunk metadata exactly as the raw
        AQL join wrote them — same fields, same positions, unchanged keys."""
        import retriever.genieai_retriever_arangodb as mod

        def row(cid):
            d = MagicMock()
            d.id = cid
            d.metadata = {}
            return {"doc": d}

        search_res = [row("k1"), row("k2"), row("k3")]
        identity_by_key = {
            "k1": {"repo_id": "r-open", "bundle_version": 3},
            "k3": {"repo_id": None, "bundle_version": None},  # an unresolved row: metadata untouched
        }
        mod._apply_identity_enrichment(search_res, identity_by_key)
        assert search_res[0]["doc"].metadata["repo_id"] == "r-open"
        assert search_res[0]["doc"].metadata["bundle_version"] == 3
        assert "repo_id" not in search_res[1]["doc"].metadata
        assert "repo_id" not in search_res[2]["doc"].metadata

    def test_service_token_uses_client_credentials_and_caches(self, monkeypatch):
        import retriever.genieai_retriever_arangodb as mod

        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3000/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        mod._token_cache["token"] = None
        mod._token_cache["expires_at"] = 0.0
        with patch.object(mod, "_post_oauth_token") as post:
            post.return_value = {"access_token": "tok-1", "expires_in": 300}
            t1 = mod._service_token()
            t2 = mod._service_token()
        assert t1 == t2 == "tok-1"
        post.assert_called_once()
        args = post.call_args.args
        assert args[0] == "https://kc/token"
        assert args[1] == {
            "grant_type": "client_credentials",
            "client_id": "okf-identity-join",
            "client_secret": "s3cret",
        }


class TestOnlyReaderRatchet:
    def test_the_retriever_no_longer_names_the_control_plane(self):
        """The repo-wide ratchet: after the D12 migration the retriever never
        names okf_concepts_meta — okf-server is the only reader of its
        control plane."""
        import pathlib

        src = pathlib.Path(retriever_source()).read_text(encoding="utf-8")
        assert "okf_concepts_meta" not in src


def retriever_source():
    import retriever.genieai_retriever_arangodb as mod

    return mod.__file__
