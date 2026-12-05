# SPDX-License-Identifier: Apache-2.0
"""A scenario run in-process may chdir into its workdir and set env vars (real runs get their own process).
close() must undo both, or the next test spawns a run from a deleted directory."""
import os

from engine_service.testing import fake_context


def test_close_restores_the_working_directory_and_environment():
    before_cwd, before_env = os.getcwd(), dict(os.environ)
    ctx = fake_context()
    os.chdir(ctx.workdir)
    os.environ["SCENARIO_SET_THIS"] = "1"
    ctx.close()
    assert os.getcwd() == before_cwd
    assert "SCENARIO_SET_THIS" not in os.environ
    assert dict(os.environ) == before_env
    assert not ctx.workdir.exists()
