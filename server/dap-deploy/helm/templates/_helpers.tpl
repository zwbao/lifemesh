{{- define "lifemesh-dap.name" -}}lifemesh-dap{{- end -}}
{{- define "lifemesh-dap.leader.fullname" -}}{{ include "lifemesh-dap.name" . }}-leader{{- end -}}
{{- define "lifemesh-dap.helper.fullname" -}}{{ include "lifemesh-dap.name" . }}-helper{{- end -}}
{{- define "lifemesh-dap.labels" -}}
app.kubernetes.io/part-of: lifemesh
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
app.kubernetes.io/version: {{ .Chart.AppVersion }}
{{- end -}}
