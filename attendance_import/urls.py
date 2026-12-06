from django.urls import path

from . import views

app_name = "attendance_import"
urlpatterns = [
    path("", views.batch_list, name="list"),
    path("upload/", views.upload, name="upload"),
    path("batch/<int:pk>/", views.batch_detail, name="batch"),
    path("batch/<int:pk>/confirm/", views.batch_confirm, name="confirm"),
    path("batch/<int:pk>/cancel/", views.batch_cancel, name="cancel"),
    path("conflicts/", views.conflict_list, name="conflicts"),
    path("conflicts/<int:pk>/resolve/", views.conflict_resolve, name="resolve"),
    path("batch/<int:pk>/download/", views.batch_download, name="download"),
    path("daily/", views.daily_view, name="daily"),
    path("people/", views.people_view, name="people"),
    path("people/<str:code>/", views.person_view, name="person"),
]
