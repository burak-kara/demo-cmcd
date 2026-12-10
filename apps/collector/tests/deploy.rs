// Copyright 2026 The MOQtail Authors
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! The Grafana files in `deploy/` agree with each other. A shared Grafana has other datasources and
//! its own default one (docs/deployment.md), so every query of the dashboard must name the CMCD
//! datasource: one that names none would query the shared default.

use serde_json::Value;

const DASHBOARD: &str = include_str!("../../../deploy/grafana/dashboards/cmcd.json");
const DATASOURCE: &str =
  include_str!("../../../deploy/grafana/provisioning/datasources/clickhouse.yaml");

/// The uid of the provisioned datasource.
fn datasource_uid() -> &'static str {
  DATASOURCE
    .lines()
    .find_map(|line| line.trim().strip_prefix("uid: "))
    .expect("the datasource file sets a uid")
}

/// Every panel, the panels inside rows included.
fn panels(list: &[Value]) -> Vec<&Value> {
  list
    .iter()
    .flat_map(|panel| {
      let inner = panel["panels"].as_array().map_or(&[][..], Vec::as_slice);
      std::iter::once(panel).chain(panels(inner))
    })
    .collect()
}

/// Every `datasource` value in `value`, at any depth.
fn datasources(value: &Value) -> Vec<&Value> {
  match value {
    Value::Object(map) => map
      .iter()
      .flat_map(|(key, inner)| {
        let own = (key == "datasource").then_some(inner);
        own.into_iter().chain(datasources(inner))
      })
      .collect(),
    Value::Array(list) => list.iter().flat_map(datasources).collect(),
    _ => Vec::new(),
  }
}

#[test]
fn every_dashboard_query_names_the_provisioned_datasource() {
  let dashboard: Value = serde_json::from_str(DASHBOARD).unwrap();
  let uid = datasource_uid();

  let panels = panels(dashboard["panels"].as_array().unwrap());
  let variables = dashboard["templating"]["list"].as_array().unwrap();
  let queries = panels
    .iter()
    .filter(|panel| panel["type"] != "row")
    .copied()
    .chain(
      panels
        .iter()
        .flat_map(|panel| panel["targets"].as_array().into_iter().flatten()),
    )
    .chain(
      variables
        .iter()
        .filter(|variable| variable["type"] == "query"),
    );
  for query in queries {
    // Panels have a title, variables a name, panel queries a refId.
    let label = ["title", "name", "refId"].map(|key| &query[key]);
    assert!(
      query.get("datasource").is_some(),
      "names no datasource: {label:?}"
    );
  }

  let refs = datasources(&dashboard);
  assert!(!refs.is_empty());
  for datasource in refs {
    assert_eq!(datasource["uid"], uid, "{datasource}");
    assert_eq!(
      datasource["type"], "grafana-clickhouse-datasource",
      "{datasource}"
    );
  }
}
